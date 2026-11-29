/**
 * 内置 Live2D 窗口（webl2d）适配器私有配置与纯逻辑。
 *
 * 模型注册表：每个导入的模型一条记录（目录名即 id），映射按模型独立保存。
 * 只由 webl2d 驱动、l2d 窗口与其设置面板读写；不进入 core 或全局公开设置。
 *
 * 事件→动作/表情的解析逻辑抽成纯函数，便于在 vitest 里不加载 pixi 就能测。
 */

import { AVATAR_ACTIONS, AVATAR_EMOTIONS } from "@dounai/core";

export interface Webl2dModelEntry {
  /** 稳定 id = 导入时的模型目录名 */
  id: string;
  label: string;
  /** 模型目录绝对路径（应用数据目录下） */
  dir: string;
  /** .model3.json 相对 dir 的路径（统一 / 分隔） */
  modelJson: string;
  /** 显示缩放；相对窗口高度的比例，默认按模型画布高 2.0 换算 */
  scale: number;
  /** 水平偏移，-1..1，相对窗口宽度 */
  offsetX: number;
  /** 垂直偏移，-1..1，相对窗口高度 */
  offsetY: number;
  /** 语义动作 id -> motion，"组名/index" 或 "组名/文件名" */
  actionMotions: Record<string, string>;
  /** 情绪 -> 表情 name 或表情文件名 */
  expressionMap: Record<string, string>;
  /** talking 期间循环的动作，"组名/index" 或 "组名/文件名" */
  talkingMotions: string[];
  /** 未配置 talkingMotions 时自动用模型 Idle 组 */
  autoIdle: boolean;
  updatedAt: number;
}

export interface Webl2dDriverConfig {
  activeModelId: string;
  models: Record<string, Webl2dModelEntry>;
  /** 选择 webl2d 驱动后打开悬浮窗时是否自动唤起 l2d 窗口 */
  connectTimeoutMs: number;
}

export function createModelEntry(
  id: string,
  dir: string,
  modelJson: string,
  label?: string,
): Webl2dModelEntry {
  return normalizeModelEntry(
    {
      id,
      dir,
      modelJson,
      label: label ?? id,
      updatedAt: Date.now(),
    },
    id,
  );
}

function clampOffset(value: unknown, fallback = 0): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(-1, num));
}

function clampScale(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return 0.9;
  return Math.min(4, Math.max(0.05, num));
}

/** 归一化一个模型记录，缺失字段补默认。 */
export function normalizeModelEntry(
  value: Partial<Webl2dModelEntry>,
  fallbackId: string,
): Webl2dModelEntry {
  const id = value.id || fallbackId;
  return {
    id,
    label: value.label || id,
    dir: typeof value.dir === "string" ? value.dir : "",
    modelJson: typeof value.modelJson === "string" ? value.modelJson.replace(/\\/g, "/") : "",
    scale: clampScale(value.scale ?? 0.9),
    offsetX: clampOffset(value.offsetX),
    offsetY: clampOffset(value.offsetY ?? 0.1),
    actionMotions: { ...(value.actionMotions ?? {}) },
    expressionMap: { ...(value.expressionMap ?? {}) },
    talkingMotions: [...(value.talkingMotions ?? [])],
    autoIdle: value.autoIdle !== false,
    updatedAt: value.updatedAt ?? Date.now(),
  };
}

/** 读取配置并归一化；损坏字段回默认，不让驱动因配置问题连不上。 */
export function readWebl2dConfig(value: unknown): Webl2dDriverConfig {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<Webl2dDriverConfig>;
  const models: Record<string, Webl2dModelEntry> = {};
  if (raw.models && typeof raw.models === "object") {
    for (const [key, item] of Object.entries(raw.models)) {
      if (!item || typeof item !== "object") continue;
      const entry = normalizeModelEntry(item as Partial<Webl2dModelEntry>, key);
      if (entry.dir && entry.modelJson) models[entry.id] = entry;
    }
  }
  const ids = Object.keys(models);
  const activeModelId =
    typeof raw.activeModelId === "string" && models[raw.activeModelId]
      ? raw.activeModelId
      : (ids[0] ?? "");
  return {
    activeModelId,
    models,
    connectTimeoutMs:
      typeof raw.connectTimeoutMs === "number" && raw.connectTimeoutMs > 0
        ? raw.connectTimeoutMs
        : 8_000,
  };
}

export function activeModel(config: Webl2dDriverConfig): Webl2dModelEntry | null {
  return config.models[config.activeModelId] ?? Object.values(config.models)[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* model3.json 清单                                                    */
/* ------------------------------------------------------------------ */

export interface Webl2dManifestMotionGroup {
  group: string;
  files: string[];
}

export interface Webl2dManifestExpression {
  name: string;
  file: string;
}

export interface Webl2dManifest {
  motions: Webl2dManifestMotionGroup[];
  expressions: Webl2dManifestExpression[];
  /** 模型画布高（Cubism units）；用于把 scale 换算成显示尺寸 */
  canvasHeight?: number;
}

/** 解析 Cubism model3.json 为设置面板需要的清单；宽松解析，缺字段给空。 */
export function parseModel3Json(value: unknown): Webl2dManifest {
  const raw = (value && typeof value === "object" ? value : {}) as {
    FileReferences?: Record<string, unknown>;
    fileReferences?: Record<string, unknown>;
  };
  const refs = raw.FileReferences ?? raw.fileReferences ?? {};
  const motionsRaw = refs.Motions ?? (refs as Record<string, unknown>).motions;
  const motions: Webl2dManifestMotionGroup[] = [];
  if (motionsRaw && typeof motionsRaw === "object") {
    for (const [group, entries] of Object.entries(motionsRaw as Record<string, unknown>)) {
      const files = Array.isArray(entries)
        ? entries
            .map((entry) =>
              entry && typeof entry === "object"
                ? String((entry as { File?: unknown }).File ?? (entry as { file?: unknown }).file ?? "")
                : "",
            )
            .filter((file) => file.length > 0)
        : [];
      if (files.length > 0) motions.push({ group, files });
    }
  }
  const expressionsRaw = refs.Expressions ?? (refs as Record<string, unknown>).expressions;
  const expressions: Webl2dManifestExpression[] = [];
  if (Array.isArray(expressionsRaw)) {
    for (const entry of expressionsRaw) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { Name?: unknown; File?: unknown; name?: unknown; file?: unknown };
      const file = String(record.File ?? record.file ?? "");
      if (!file) continue;
      expressions.push({ name: String(record.Name ?? record.name ?? file), file });
    }
  }
  const layoutRaw = refs.Layout ?? (refs as Record<string, unknown>).layout;
  const canvasHeight =
    layoutRaw && typeof layoutRaw === "object"
      ? Number((layoutRaw as { Height?: unknown; height?: unknown }).Height ??
          (layoutRaw as { height?: unknown }).height)
      : NaN;
  return {
    motions,
    expressions,
    ...(Number.isFinite(canvasHeight) && canvasHeight > 0 ? { canvasHeight } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* motion / expression 解析                                            */
/* ------------------------------------------------------------------ */

export interface ResolvedMotion {
  group: string;
  index: number;
}

/**
 * 把映射值解析成 motion 组 + 下标。
 * 接受 "Idle/0"、"Idle/haru_g_m06.motion3.json"；文件名匹配不区分路径分隔符。
 */
export function resolveMotion(
  manifest: Webl2dManifest,
  value: string,
): ResolvedMotion | null {
  if (!value) return null;
  const slash = value.indexOf("/");
  const group = slash >= 0 ? value.slice(0, slash) : value;
  const rest = slash >= 0 ? value.slice(slash + 1) : "";
  const groups = manifest.motions.filter((entry) => entry.group === group);
  const target = groups[0];
  if (!target) return null;
  if (rest === "" || /^\d+$/.test(rest)) {
    const index = rest === "" ? 0 : Number(rest);
    return index < target.files.length ? { group, index } : null;
  }
  const base = rest.split("/").pop()?.toLowerCase() ?? "";
  const index = target.files.findIndex((file) => file.split("/").pop()?.toLowerCase() === base);
  return index >= 0 ? { group, index } : null;
}

/** 表情映射值 -> 表情文件；支持 name 精确匹配与文件名匹配。 */
export function resolveExpression(
  manifest: Webl2dManifest,
  value: string,
): string | null {
  if (!value) return null;
  const direct = manifest.expressions.find(
    (expression) => expression.name === value || expression.file === value,
  );
  if (direct) return direct.file;
  const base = value.split("/").pop()?.toLowerCase() ?? "";
  const byFile = manifest.expressions.find(
    (expression) => expression.file.split("/").pop()?.toLowerCase() === base,
  );
  return byFile ? byFile.file : null;
}

/* ------------------------------------------------------------------ */
/* 能力推导                                                            */
/* ------------------------------------------------------------------ */

export interface Webl2dCapabilitiesPayload {
  contractVersion: 1;
  actions: string[];
  emotions: string[];
  lipSync: "envelope";
  parameterOverride: boolean;
  audioPlayback: "host";
  modelSwitch: boolean;
  maxRateHz: number;
  /** 给设置面板用的原始清单 */
  motions: Webl2dManifestMotionGroup[];
  expressions: Webl2dManifestExpression[];
  modelId: string;
}

/**
 * 由 映射配置 + 模型清单 推导能力。
 * 未映射的动作/情绪不进能力 → 模型层不会生成对应语义动作（与 LVE 行为一致）。
 */
export function deriveCapabilities(
  model: Webl2dModelEntry,
  manifest: Webl2dManifest,
): Webl2dCapabilitiesPayload {
  const actions = AVATAR_ACTIONS.filter((id) => resolveMotion(manifest, model.actionMotions[id] ?? ""));
  const emotions = AVATAR_EMOTIONS.filter((emotion) =>
    resolveExpression(manifest, model.expressionMap[emotion] ?? ""),
  );
  return {
    contractVersion: 1,
    actions: [...actions],
    emotions: [...emotions],
    lipSync: "envelope",
    parameterOverride: true,
    audioPlayback: "host",
    modelSwitch: true,
    maxRateHz: 30,
    motions: manifest.motions,
    expressions: manifest.expressions,
    modelId: model.id,
  };
}

/** l2d 窗口收到事件后要执行的指令；渲染层只执行，不解析配置。 */
export type Webl2dCommand =
  | { kind: "motion"; group: string; index: number; priority: "idle" | "normal" | "force" }
  | { kind: "expression"; file: string }
  | { kind: "clearExpression" }
  | { kind: "mouth"; level: number }
  | { kind: "startTalking" }
  | { kind: "stopTalking" };

export type Webl2dPriority = "idle" | "normal" | "force";

/**
 * 语义事件 → 渲染指令序列。
 *
 * - state：进入 talking 启动循环，退出停止；非 talking 态按映射播状态动作（目前只用 idle）。
 * - emotion：映射到表情；emotion 为 null 清表情。
 * - action：映射到 motion，force 优先级。
 * - speech：口型电平直接下发。
 */
export function translateEvent(
  event: { type: string; [key: string]: unknown },
  model: Webl2dModelEntry,
  manifest: Webl2dManifest,
): Webl2dCommand[] {
  const commands: Webl2dCommand[] = [];
  switch (event.type) {
    case "state": {
      const state = String((event as { state?: unknown }).state ?? "");
      if (state === "talking") {
        commands.push({ kind: "startTalking" });
      } else {
        commands.push({ kind: "stopTalking" });
        if (state !== "emotion") commands.push({ kind: "clearExpression" });
      }
      break;
    }
    case "emotion": {
      const emotion = (event as { emotion?: unknown }).emotion;
      if (!emotion) {
        commands.push({ kind: "clearExpression" });
        break;
      }
      const file = resolveExpression(manifest, model.expressionMap[String(emotion)] ?? "");
      if (file) commands.push({ kind: "expression", file });
      break;
    }
    case "action": {
      const id = String((event as { id?: unknown }).id ?? "");
      const motion = resolveMotion(manifest, model.actionMotions[id] ?? "");
      if (motion) commands.push({ kind: "motion", ...motion, priority: "force" });
      break;
    }
    case "motion": {
      // 设置面板试播直发的 motion 值
      const name = String((event as { name?: unknown }).name ?? "");
      const motion = resolveMotion(manifest, name);
      if (motion) commands.push({ kind: "motion", ...motion, priority: "force" });
      break;
    }
    case "speech": {
      const level = Number((event as { level?: unknown }).level);
      commands.push({
        kind: "mouth",
        level: Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0,
      });
      break;
    }
    default:
      break;
  }
  return commands;
}

/** talking 循环要用的动作列表；未配置且 autoIdle 时用 Idle 组。 */
export function talkingMotionsFor(
  model: Webl2dModelEntry,
  manifest: Webl2dManifest,
): ResolvedMotion[] {
  if (model.talkingMotions.length > 0) {
    const resolved = model.talkingMotions
      .map((value) => resolveMotion(manifest, value))
      .filter((motion): motion is ResolvedMotion => motion !== null);
    if (resolved.length > 0) return resolved;
  }
  if (!model.autoIdle) return [];
  const idle = manifest.motions.find((entry) => entry.group.toLowerCase() === "idle");
  if (!idle) return [];
  return idle.files.map((_, index) => ({ group: idle.group, index }));
}
