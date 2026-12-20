/**
 * 内置 Live2D 窗口：pixi.js + pixi-live2d-display(cubism4) 渲染层。
 *
 * 边界：
 *  - 配置（模型注册表 / 映射 / 缩放偏移）读自身 localStorage（与主窗口、设置窗
 *    共用 WebView2 数据目录，天然同步）；
 *  - 事件来自主窗口 webl2d 驱动的 `dounai://l2d-event` 转发；模型加载完成后
 *    用 `dounai://l2d-caps` 回报能力（含清单，供设置面板显示）；
 *  - 不做任何对话编排，主窗口不可用时本窗口只是不动的模型。
 *
 * 交互：按住拖动窗口（Tauri drag region）；滚轮缩放并记忆；设置变更自动重载。
 */

import * as PIXI from "pixi.js";
import { install as installUnsafeEval } from "@pixi/unsafe-eval";
import { Live2DModel } from "pixi-live2d-display/cubism4";
import {
  createModelEntry,
  deriveCapabilities,
  parseModel3Json,
  readWebl2dConfig,
  talkingMotionsFor,
  translateEvent,
  type Webl2dCommand,
  type Webl2dManifest,
  type Webl2dCapabilitiesPayload,
  type Webl2dModelEntry,
} from "../avatar/output/webl2d-config.js";
import type { AvatarEvent } from "../avatar/output/types.js";
import { buildAssetUrl } from "../asset-url.js";
import { emitAppEvent, listenAppEvent } from "../ui/bridge.js";
import {
  packImageData,
  packOpaque,
  startMaskReporter,
  syncClickThroughSetting,
  watchClickThroughSetting,
  type ClickMask,
} from "../ui/click-mask.js";
import { loadSettings, saveSettings } from "../ui/settings.js";

const L2D_EVENT_CHANNEL = "dounai://l2d-event";
const L2D_CAPS_CHANNEL = "dounai://l2d-caps";
const L2D_CAPS_REQUEST_CHANNEL = "dounai://l2d-caps-request";
const L2D_RELOAD_CHANNEL = "dounai://l2d-reload";

const MOTION_PRIORITY = { idle: 1, normal: 2, force: 3 } as const;

/**
 * 口型增益。
 *
 * speech 电平是 0..1 的 RMS 包络，实测直接写参数几乎看不出嘴动；
 * `ParamMouthOpenY` 的标准范围是 0..1（Cubism 会把越界值钳到参数上下限），
 * 因此放大后必须自己钳回 1，否则任何大于 0.03 的电平都会把嘴写死成全开。
 */
const MOUTH_GAIN = 2.5;

interface TauriCore {
  convertFileSrc?: (path: string, protocol?: string) => string;
}

function convertFileSrc(path: string): string {
  const core = (globalThis as { __TAURI__?: { core?: TauriCore } }).__TAURI__?.core;
  if (!core?.convertFileSrc) throw new Error("当前环境没有 Tauri asset 桥接");
  // 逐段编码，保留字面 "/"；否则 pixi 解析模型内相对资源路径时目录会丢失。
  return buildAssetUrl(path, (p) => core.convertFileSrc!(p));
}

const el = {
  stage: document.getElementById("l2d-stage") as HTMLElement,
  overlay: document.getElementById("l2d-overlay") as HTMLElement,
  overlayTitle: document.getElementById("l2d-overlay-title") as HTMLElement,
  overlayDetail: document.getElementById("l2d-overlay-detail") as HTMLElement,
};

function showError(title: string, detail: string): void {
  el.overlayTitle.textContent = title;
  el.overlayDetail.textContent = detail;
  el.overlay.hidden = false;
}

function hideError(): void {
  el.overlay.hidden = true;
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

if (!(globalThis as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
  showError(
    "缺少 Cubism Core 运行时",
    "请在仓库根目录执行：\nnpm run setup:l2d\n然后重启 Live2D 窗口。",
  );
}

Live2DModel.registerTicker(PIXI.Ticker);

// Tauri CSP 禁 eval，pixi v6 默认 ShaderSystem 要用 Function 编译 shader，
// 不装 unsafe-eval 替补实现时 Application 构造直接抛错（窗口表现为全透明）。
installUnsafeEval(PIXI);

let app: PIXI.Application;
try {
  app = new PIXI.Application({
    backgroundAlpha: 0,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    resizeTo: window,
    // 点击穿透要读回 alpha；不保留 drawing buffer 时帧外 readPixels 是空的。
    preserveDrawingBuffer: true,
  });
} catch (error) {
  showError(
    "Live2D 渲染器初始化失败",
    error instanceof Error ? error.message : String(error),
  );
  throw error;
}
el.stage.appendChild(app.view as HTMLCanvasElement);

/** 口型目标电平与平滑值；ticker 每帧写入核心参数。 */
let mouthTarget = 0;
let mouthLevel = 0;

// LOW 优先级：保证在本帧 Live2D 模型自身 update 之后执行，
// 否则动作关键帧会覆盖口型参数。
PIXI.Ticker.shared.add(
  () => {
    const model = current.model;
    if (!model) return;
    const core = (model.internalModel as unknown as {
      coreModel?: {
        setParameterValueById: (id: string, value: number) => void;
      };
    }).coreModel;
    if (!core) return;
    mouthLevel += (mouthTarget - mouthLevel) * 0.35;
    try {
      core.setParameterValueById(
        "ParamMouthOpenY",
        Math.min(1, Math.max(0, mouthLevel * MOUTH_GAIN)),
      );
    } catch {
      // 模型没有该参数时静默跳过（与 LVE 的 lipSync=none 行为一致）
    }
  },
  null,
  PIXI.UPDATE_PRIORITY.LOW,
);

/* ------------------------------------------------------------------ */
/* 模型加载                                                            */
/* ------------------------------------------------------------------ */

/** 当前模型与其清单；加载失败时为 null，窗口显示错误浮层。 */
const current: {
  entry: Webl2dModelEntry | null;
  manifest: Webl2dManifest | null;
  model: Live2DModel | null;
  source: string;
  caps: Webl2dCapabilitiesPayload | null;
} = { entry: null, manifest: null, model: null, source: "", caps: null };

let loadSeq = 0;

async function loadActiveModel(): Promise<void> {
  const seq = ++loadSeq;
  const config = readWebl2dConfig(loadSettings().driverConfigs.webl2d);
  const entry = config.models[config.activeModelId] ?? Object.values(config.models)[0] ?? null;

  destroyCurrent();
  current.entry = entry;
  if (!entry) {
    showError(
      "还没有 Live2D 模型",
      "打开 Dounai 设置 → 形象输出 → 内置 Live2D 窗口，\n导入一个 Cubism 3/4/5 模型包（.zip）。",
    );
    void emitAppEvent(L2D_CAPS_CHANNEL, null);
    return;
  }

  try {
    const manifestUrl = convertFileSrc(`${entry.dir}/${entry.modelJson}`);
    const response = await fetch(manifestUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = parseModel3Json(await response.json());
    current.manifest = manifest;

    const model = await Live2DModel.from(`${manifestUrl}${manifestUrl.includes("?") ? "&" : "?"}dounai=${Date.now()}`, {
      autoUpdate: true,
    });
    if (seq !== loadSeq) {
      model.destroy();
      return;
    }
    current.model = model;
    current.source = `${entry.dir}/${entry.modelJson}`;
    app.stage.addChild(model);
    applyLayout(entry);
    hideError();
    emitCaps(entry, manifest);
    startIdleMotion(entry, manifest);
  } catch (error) {
    if (seq !== loadSeq) return;
    const detail = error instanceof Error ? error.message : String(error);
    showError("Live2D 模型加载失败", `${entry.label}\n${detail}`);
    void emitAppEvent(L2D_CAPS_CHANNEL, null);
  }
}

function destroyCurrent(): void {
  // 先停 talking 定时器：否则旧模型的动作列表会继续在新模型上循环播放。
  stopTalking();
  if (current.model) {
    app.stage.removeChild(current.model);
    current.model.destroy();
  }
  current.model = null;
  current.manifest = null;
  current.caps = null;
  mouthTarget = 0;
  mouthLevel = 0;
}

function emitCaps(entry: Webl2dModelEntry, manifest: Webl2dManifest): void {
  const caps = deriveCapabilities(entry, manifest);
  current.caps = caps;
  void emitAppEvent(L2D_CAPS_CHANNEL, caps);
}

/** scale 相对窗口高度；offset -1..1 相对窗口半宽/半高。 */
function applyLayout(entry: Webl2dModelEntry): void {
  const model = current.model;
  if (!model) return;
  const internal = model.internalModel as unknown as {
    originalWidth?: number;
    originalHeight?: number;
  };
  const originalHeight = internal.originalHeight ?? model.height ?? 1;
  const targetHeight = Math.max(1, app.screen.height * entry.scale);
  const scale = targetHeight / originalHeight;
  model.scale.set(scale);
  model.anchor.set(0.5, 0.5);
  model.position.set(
    app.screen.width * (0.5 + entry.offsetX / 2),
    app.screen.height * (0.5 + entry.offsetY / 2),
  );
}

window.addEventListener("resize", () => {
  if (current.entry) applyLayout(current.entry);
});

/* ------------------------------------------------------------------ */
/* 动作 / 表情 / 口型执行                                              */
/* ------------------------------------------------------------------ */

let talkingTimer: number | null = null;
let talkingIndex = 0;

function startTalking(): void {
  stopTalking();
  const { entry, manifest } = current;
  if (!entry || !manifest) return;
  const motions = talkingMotionsFor(entry, manifest);
  if (motions.length === 0) return;
  playMotion(motions[talkingIndex % motions.length]!, "normal");
  talkingIndex += 1;
  talkingTimer = window.setInterval(() => {
    const next = motions[talkingIndex % motions.length];
    talkingIndex += 1;
    if (next) playMotion(next, "normal");
  }, 4_000);
}

function stopTalking(): void {
  if (talkingTimer !== null) {
    window.clearInterval(talkingTimer);
    talkingTimer = null;
  }
}

function startIdleMotion(entry: Webl2dModelEntry, manifest: Webl2dManifest): void {
  const motions = talkingMotionsFor({ ...entry, talkingMotions: [] }, manifest);
  if (motions.length > 0) playMotion(motions[0]!, "idle");
}

function playMotion(motion: { group: string; index: number }, priority: keyof typeof MOTION_PRIORITY): void {
  void current.model?.motion(motion.group, motion.index, MOTION_PRIORITY[priority]);
}

function playExpression(file: string): void {
  const model = current.model;
  if (!model) return;
  const settings = (model.internalModel as unknown as {
    settings?: { expressions?: Array<{ Name?: string; File?: string }> };
  }).settings;
  const expressions = settings?.expressions ?? [];
  const index = expressions.findIndex(
    (expression) =>
      expression.File === file ||
      expression.File?.split("/").pop()?.toLowerCase() === file.split("/").pop()?.toLowerCase(),
  );
  if (index >= 0) void model.expression(index);
}

function clearExpression(): void {
  const manager = (
    current.model?.internalModel as unknown as {
      motionManager?: { expressionManager?: { resetExpression: () => void } };
    }
  )?.motionManager?.expressionManager;
  try {
    manager?.resetExpression();
  } catch {
    // 无表情管理器的模型跳过
  }
}

function executeCommands(commands: Webl2dCommand[]): void {
  for (const command of commands) {
    switch (command.kind) {
      case "motion":
        playMotion({ group: command.group, index: command.index }, command.priority);
        break;
      case "expression":
        playExpression(command.file);
        break;
      case "clearExpression":
        clearExpression();
        break;
      case "mouth":
        mouthTarget = command.level;
        break;
      case "startTalking":
        startTalking();
        break;
      case "stopTalking":
        stopTalking();
        break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 桥接：事件、重载、缩放                                              */
/* ------------------------------------------------------------------ */

listenAppEvent(L2D_EVENT_CHANNEL, (payload) => {
  const { entry, manifest } = current;
  if (!entry || !manifest || !payload || typeof payload !== "object") return;
  executeCommands(translateEvent(payload as AvatarEvent, entry, manifest));
});

listenAppEvent(L2D_RELOAD_CHANNEL, () => void loadActiveModel());

// 主窗口重新连接（或窗口已存在时再次启用驱动）不会重新加载模型，
// 这里直接把上次的能力回报重发一次，避免 connect 等到超时。
listenAppEvent(L2D_CAPS_REQUEST_CHANNEL, () => {
  if (current.caps) void emitAppEvent(L2D_CAPS_CHANNEL, current.caps);
});

// 设置窗口保存形象配置后会广播；配置属于本驱动时重载模型。
listenAppEvent("dounai://avatar-settings", () => {
  const config = readWebl2dConfig(loadSettings().driverConfigs.webl2d);
  const entry = config.models[config.activeModelId] ?? Object.values(config.models)[0] ?? null;
  const nextSource = entry ? `${entry.dir}/${entry.modelJson}` : "";
  if (nextSource !== current.source) void loadActiveModel();
  else if (entry && current.model) applyLayout(entry);
});

/** 滚轮缩放：调当前模型 scale 并写回配置（防抖保存）。 */
let saveTimer: number | null = null;
window.addEventListener(
  "wheel",
  (event) => {
    const entry = current.entry;
    if (!entry || !current.model) return;
    event.preventDefault();
    entry.scale = Math.min(4, Math.max(0.05, entry.scale * (event.deltaY > 0 ? 0.94 : 1.06)));
    applyLayout(entry);
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      const settings = loadSettings();
      const config = readWebl2dConfig(settings.driverConfigs.webl2d);
      const model = config.models[entry.id] ?? createModelEntry(entry.id, entry.dir, entry.modelJson);
      config.models[entry.id] = { ...model, scale: entry.scale, updatedAt: Date.now() };
      settings.driverConfigs.webl2d = config;
      saveSettings(settings);
    }, 400);
  },
  { passive: false },
);

void loadActiveModel();

/* ------------------------------------------------------------------ */
/* 透明区域点击穿透                                                    */
/* ------------------------------------------------------------------ */

/** 每 4 逻辑像素一格；主进程按逻辑坐标查询掩码。 */
const MASK_SCALE = 4;

const maskCanvas = document.createElement("canvas");
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

function captureClickMask(): ClickMask | null {
  const width = Math.max(1, Math.min(256, Math.round(window.innerWidth / MASK_SCALE)));
  const height = Math.max(1, Math.min(256, Math.round(window.innerHeight / MASK_SCALE)));
  if (!maskCtx) return null;
  if (maskCanvas.width !== width || maskCanvas.height !== height) {
    maskCanvas.width = width;
    maskCanvas.height = height;
  }

  // 错误浮层盖住整窗：整窗都要能点，不能穿透。
  if (!el.overlay.hidden) {
    return { width, height, bits: packOpaque(new Uint8Array(width * height).fill(1)) };
  }

  const canvas = app.view as HTMLCanvasElement;
  if (!canvas || canvas.width === 0 || canvas.height === 0) {
    return { width, height, bits: packOpaque(new Uint8Array(width * height)) };
  }

  maskCtx.clearRect(0, 0, width, height);
  maskCtx.drawImage(canvas, 0, 0, width, height);
  return { width, height, bits: packImageData(maskCtx.getImageData(0, 0, width, height)) };
}

startMaskReporter("l2d", captureClickMask);
syncClickThroughSetting();
watchClickThroughSetting();
