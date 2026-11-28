/**
 * 独立设置窗口。
 *
 * 悬浮窗只保留人格/模型与对话；输入层、模型层、语音层的配置入口，
 * 以及音频输出、音量、勿扰、置顶集中在这里。
 *
 * 密钥约定不变：设置窗口只打开各模块自带的管理界面，不读取、不存储密钥。
 */

import { InputAdapter, LLMAdapter, OutputAdapter } from "@dounai/core";
import { loadSettings, saveSettings } from "./settings.js";
import { emitAppEvent, invokeApp, openModuleAdmin, discoverLve } from "./bridge.js";
import { createHttpClient } from "./transport.js";
import { LveOutput } from "../avatar/output/lve.js";
import {
  parseJsonObject as parseConfigObject,
  parseStringArray as parseConfigArray,
} from "./avatar-json.js";

function must<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少必需元素 #${id}`);
  return node as T;
}

const el = {
  refresh: must<HTMLButtonElement>("refresh-status"),
  endpointInput: must<HTMLElement>("endpoint-input"),
  endpointLlm: must<HTMLElement>("endpoint-llm"),
  endpointOutput: must<HTMLElement>("endpoint-output"),
  statusInput: must<HTMLElement>("status-input"),
  statusLlm: must<HTMLElement>("status-llm"),
  statusOutput: must<HTMLElement>("status-output"),
  audioDevice: must<HTMLSelectElement>("audio-device"),
  audioVolume: must<HTMLInputElement>("audio-volume"),
  volumeValue: must<HTMLOutputElement>("volume-value"),
  testAudio: must<HTMLButtonElement>("test-audio"),
  avatarDriver: must<HTMLSelectElement>("avatar-driver"),
  lveUrl: must<HTMLInputElement>("lve-url"),
  lveModel: must<HTMLInputElement>("lve-model"),
  lveStateMotions: must<HTMLTextAreaElement>("lve-state-motions"),
  lveTalkingMotions: must<HTMLTextAreaElement>("lve-talking-motions"),
  lveActionMotions: must<HTMLTextAreaElement>("lve-action-motions"),
  lveExpressionMap: must<HTMLTextAreaElement>("lve-expression-map"),
  lveDiscover: must<HTMLButtonElement>("lve-discover"),
  lveTest: must<HTMLButtonElement>("lve-test"),
  lveExpButtons: must<HTMLElement>("lve-exp-buttons"),
  lveDebugMotion: must<HTMLInputElement>("lve-debug-motion"),
  lveDebugMotionRun: must<HTMLButtonElement>("lve-debug-motion-run"),
  lveDebugLog: must<HTMLElement>("lve-debug-log"),
  avatarNote: must<HTMLElement>("avatar-note"),
  dnd: must<HTMLInputElement>("dnd"),
  alwaysTop: must<HTMLInputElement>("always-top"),
  note: must<HTMLElement>("page-note"),
};

const settings = loadSettings();
const http = createHttpClient();
const input = new InputAdapter(settings.endpoints.input, http);
const llm = new LLMAdapter(settings.endpoints.llm, http);
const output = new OutputAdapter(settings.endpoints.output, http);

let currentDevice = settings.outputDevice ?? "";
let currentVolume = clampVolume(settings.audioVolume ?? 1);
let debugLve: LveOutput | null = null;

function clampVolume(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

function setNote(message: string, tone: "ok" | "error" | "info" = "info"): void {
  el.note.textContent = message;
  el.note.dataset.tone = tone === "info" ? "" : tone;
}

function setStatus(node: HTMLElement, ok: boolean): void {
  node.dataset.ok = String(ok);
  node.textContent = ok ? "已连接" : "未连接";
  node.title = ok ? "健康检查通过" : "未启动，或该层厂商尚未配置密钥";
}

async function refreshStatus(): Promise<void> {
  el.refresh.disabled = true;
  setStatus(el.statusInput, false);
  setStatus(el.statusLlm, false);
  setStatus(el.statusOutput, false);
  el.statusInput.textContent = "检测中";
  el.statusLlm.textContent = "检测中";
  el.statusOutput.textContent = "检测中";
  const [inputOk, llmOk, outputOk] = await Promise.all([
    input.probe().catch(() => false),
    llm.probe().catch(() => false),
    output.probe().catch(() => false),
  ]);
  setStatus(el.statusInput, inputOk);
  setStatus(el.statusLlm, llmOk);
  setStatus(el.statusOutput, outputOk);
  el.refresh.disabled = false;
}

async function loadAudioDevices(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    el.audioDevice.disabled = true;
    el.audioDevice.replaceChildren(new Option("当前环境不支持设备枚举", ""));
    return;
  }
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (device) => device.kind === "audiooutput",
  );
  el.audioDevice.replaceChildren(new Option("系统默认输出", ""));
  devices.forEach((device, index) => {
    el.audioDevice.appendChild(
      new Option(device.label || `输出设备 ${index + 1}`, device.deviceId),
    );
  });
  const known = Array.from(el.audioDevice.options).some(
    (option) => option.value === currentDevice,
  );
  if (!known) currentDevice = "";
  el.audioDevice.value = currentDevice;
  el.audioDevice.disabled = devices.length === 0;
}

async function broadcastAudio(): Promise<void> {
  settings.outputDevice = currentDevice;
  settings.audioVolume = currentVolume;
  saveSettings(settings);
  await emitAppEvent("dounai://audio-settings", {
    deviceId: currentDevice,
    volume: currentVolume,
  });
}

async function applyAudio(): Promise<void> {
  await broadcastAudio();
  setNote(currentDevice ? "音频设置已应用到悬浮窗。" : "已恢复系统默认输出。", "ok");
}

function loadAvatarSettings(): void {
  el.avatarDriver.value = settings.avatarDriver === "lve" ? "lve" : "logo";
  el.lveUrl.value = settings.lveUrl ?? "";
  el.lveModel.value = settings.lveModelFile ?? "";
  el.lveStateMotions.value = JSON.stringify(settings.lveStateMotions ?? {}, null, 2);
  el.lveTalkingMotions.value = JSON.stringify(settings.lveTalkingMotions ?? [], null, 2);
  el.lveActionMotions.value = JSON.stringify(settings.lveActionMotions ?? {}, null, 2);
  el.lveExpressionMap.value = JSON.stringify(settings.lveExpressionMap ?? {}, null, 2);
}

function parseJsonObject<T>(text: string, label: string): T | null {
  const result = parseConfigObject<T>(text);
  if (!result.ok) {
    el.avatarNote.textContent = `${label} JSON 无效：${result.error}`;
    el.avatarNote.dataset.tone = "error";
    return null;
  }
  return result.value;
}

function parseJsonArray(text: string, label: string): string[] | null {
  const result = parseConfigArray(text);
  if (!result.ok) {
    el.avatarNote.textContent = `${label} JSON 无效：${result.error}`;
    el.avatarNote.dataset.tone = "error";
    return null;
  }
  return result.value;
}

async function saveAvatarSettings(showNote = true): Promise<void> {
  const stateMotions = parseJsonObject<Record<string, string>>(
    el.lveStateMotions.value,
    "状态动作映射",
  );
  if (!stateMotions) return;
  const talkingMotions = parseJsonArray(el.lveTalkingMotions.value, "talking 动作");
  if (!talkingMotions) return;
  const actionMotions = parseJsonObject<Record<string, string>>(
    el.lveActionMotions.value,
    "语义动作映射",
  );
  if (!actionMotions) return;
  const expressionMap = parseJsonObject<Record<string, number>>(
    el.lveExpressionMap.value,
    "情绪表情映射",
  );
  if (!expressionMap) return;

  settings.avatarDriver = el.avatarDriver.value === "lve" ? "lve" : "logo";
  settings.lveUrl = el.lveUrl.value.trim();
  settings.lveModelFile = el.lveModel.value.trim();
  settings.lveStateMotions = stateMotions;
  settings.lveTalkingMotions = talkingMotions;
  settings.lveActionMotions = actionMotions;
  settings.lveExpressionMap = expressionMap;
  saveSettings(settings);
  await debugLve?.disconnect();
  debugLve = null;
  updateDebugLog();
  await emitAppEvent("dounai://avatar-settings", settings);
  if (showNote) {
    el.avatarNote.textContent = "形象设置已保存，正在请求悬浮窗重连。";
    el.avatarNote.dataset.tone = "ok";
  }
}

el.avatarDriver.addEventListener("change", () => void saveAvatarSettings());
el.lveUrl.addEventListener("change", () => void saveAvatarSettings());
el.lveModel.addEventListener("change", () => void saveAvatarSettings());
el.lveStateMotions.addEventListener("change", () => void saveAvatarSettings());
el.lveTalkingMotions.addEventListener("change", () => void saveAvatarSettings());
el.lveActionMotions.addEventListener("change", () => void saveAvatarSettings());
el.lveExpressionMap.addEventListener("change", () => void saveAvatarSettings());

el.lveDiscover.addEventListener("click", async () => {
  el.lveDiscover.disabled = true;
  try {
    const found = await discoverLve();
    el.lveUrl.value = found.url;
    if (!el.lveModel.value.trim() && found.defaultModel) {
      el.lveModel.value = found.defaultModel;
    }
    el.avatarDriver.value = "lve";
    await saveAvatarSettings(false);
    el.avatarNote.textContent = `已找到 LVE：${found.installDir}（端口 ${found.port}）`;
    el.avatarNote.dataset.tone = "ok";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    el.avatarNote.textContent = `自动检测失败：${message}`;
    el.avatarNote.dataset.tone = "error";
  } finally {
    el.lveDiscover.disabled = false;
  }
});

el.lveTest.addEventListener("click", async () => {
  const stateMotions = parseJsonObject<Record<string, string>>(
    el.lveStateMotions.value,
    "状态动作映射",
  );
  const talkingMotions = parseJsonArray(el.lveTalkingMotions.value, "talking 动作");
  const actionMotions = parseJsonObject<Record<string, string>>(
    el.lveActionMotions.value,
    "语义动作映射",
  );
  const expressionMap = parseJsonObject<Record<string, number>>(
    el.lveExpressionMap.value,
    "情绪表情映射",
  );
  if (!stateMotions || !talkingMotions || !actionMotions || !expressionMap) return;

  el.lveTest.disabled = true;
  await debugLve?.disconnect();
  debugLve = null;
  const lve = new LveOutput();
  try {
    const capabilities = await lve.connect({
      driverId: "lve",
      options: {
        url: el.lveUrl.value.trim(),
        modelFile: el.lveModel.value.trim() || undefined,
        modelIndex: 0,
        stateMotions,
        talkingMotions,
        actionMotions,
        expressionMap,
        connectTimeoutMs: 3_000,
      },
    });
    debugLve = lve;
    el.avatarNote.textContent =
      `LVE 连接成功：表情=${capabilities.expressions}，动作=${capabilities.motions}，` +
      `口型=${capabilities.lipSync}`;
    el.avatarNote.dataset.tone = "ok";
    updateDebugLog();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    el.avatarNote.textContent = `LVE 连接失败：${message}`;
    el.avatarNote.dataset.tone = "error";
    await lve.disconnect();
  } finally {
    el.lveTest.disabled = false;
  }
});

function updateDebugLog(): void {
  if (!debugLve) {
    el.lveDebugLog.textContent = "未连接：先点「测试连接」";
    return;
  }
  const sent = debugLve.lastSent();
  const response = debugLve.lastResponse();
  el.lveDebugLog.textContent = [
    `sent: ${sent ? JSON.stringify(sent) : "—"}`,
    `recv: ${response ? JSON.stringify(response) : "—"}`,
  ].join("\n");
}

function renderDebugButtons(): void {
  el.lveExpButtons.replaceChildren();
  for (let expId = 0; expId < 8; expId += 1) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn--ghost";
    button.textContent = `exp ${expId}`;
    button.addEventListener("click", () => {
      if (!debugLve) {
        el.avatarNote.textContent = "先点「测试连接」再试表情。";
        el.avatarNote.dataset.tone = "error";
        return;
      }
      try {
        debugLve.debugExpression(expId);
        el.avatarNote.textContent = `已发送 expId=${expId}`;
        el.avatarNote.dataset.tone = "ok";
        updateDebugLog();
      } catch (error) {
        el.avatarNote.textContent = `表情发送失败：${error instanceof Error ? error.message : String(error)}`;
        el.avatarNote.dataset.tone = "error";
      }
    });
    el.lveExpButtons.appendChild(button);
  }
}

el.lveDebugMotionRun.addEventListener("click", () => {
  if (!debugLve) {
    el.avatarNote.textContent = "先点「测试连接」再试动作。";
    el.avatarNote.dataset.tone = "error";
    return;
  }
  try {
    const motion = el.lveDebugMotion.value.trim() || "tap";
    debugLve.debugMotion(motion);
    el.avatarNote.textContent = `已发送 motion=${motion}`;
    el.avatarNote.dataset.tone = "ok";
    updateDebugLog();
  } catch (error) {
    el.avatarNote.textContent = `动作发送失败：${error instanceof Error ? error.message : String(error)}`;
    el.avatarNote.dataset.tone = "error";
  }
});

renderDebugButtons();

el.audioDevice.addEventListener("change", () => {
  currentDevice = el.audioDevice.value;
  void applyAudio();
});

function renderVolume(value: number): void {
  currentVolume = clampVolume(value);
  el.audioVolume.value = String(Math.round(currentVolume * 100));
  el.volumeValue.textContent = `${Math.round(currentVolume * 100)}%`;
}

el.audioVolume.addEventListener("input", () => {
  renderVolume(Number(el.audioVolume.value) / 100);
});
el.audioVolume.addEventListener("change", () => {
  void applyAudio();
});

navigator.mediaDevices?.addEventListener?.("devicechange", () => {
  void loadAudioDevices();
});

/* ------------------------------------------------------------------ */
/* 测试音：只用于确认所选输出设备，不经过悬浮窗口的播放链路              */
/* ------------------------------------------------------------------ */

function createToneUrl(): string {
  const rate = 16_000;
  const seconds = 0.6;
  const freq = 660;
  const count = Math.floor(rate * seconds);
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const write = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + count * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i += 1) {
    const sample = Math.sin((2 * Math.PI * freq * i) / rate) * 0.25 * 32767;
    view.setInt16(44 + i * 2, sample, true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

type SinkCapableAudio = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

async function playTestTone(): Promise<void> {
  const url = createToneUrl();
  const audio = new Audio(url) as SinkCapableAudio;
  audio.volume = currentVolume;
  try {
    if (audio.setSinkId) await audio.setSinkId(currentDevice || "");
    await audio.play();
    setNote("测试音已通过当前输出设备播放。", "ok");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setNote(`测试音播放失败：${message}`, "error");
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
}

el.testAudio.addEventListener("click", () => {
  void playTestTone();
});

/* ------------------------------------------------------------------ */
/* 模块管理入口                                                        */
/* ------------------------------------------------------------------ */

for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-admin]"))) {
  button.addEventListener("click", () => {
    const moduleId = button.dataset.admin ?? "";
    void openModuleAdmin(moduleId)
      .then(() => setNote(`已在系统浏览器打开 ${moduleId} 的管理界面。`, "ok"))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setNote(`打不开 ${moduleId} 的管理界面：${message}`, "error");
      });
  });
}

/* ------------------------------------------------------------------ */
/* 桌面行为                                                            */
/* ------------------------------------------------------------------ */

async function loadDesktopSettings(): Promise<void> {
  try {
    const native = await invokeApp<{ do_not_disturb: boolean; always_on_top: boolean }>(
      "get_settings",
    );
    el.dnd.checked = Boolean(native.do_not_disturb);
    el.alwaysTop.checked = Boolean(native.always_on_top);
  } catch {
    el.dnd.checked = Boolean(settings.doNotDisturb);
    el.alwaysTop.checked = true;
  }
}

el.dnd.addEventListener("change", () => {
  settings.doNotDisturb = el.dnd.checked;
  saveSettings(settings);
  void invokeApp("set_do_not_disturb", { enabled: el.dnd.checked })
    .then(() => setNote(el.dnd.checked ? "勿扰模式已开启。" : "勿扰模式已关闭。", "ok"))
    .catch(() => setNote("无法修改勿扰模式；请确认悬浮窗仍在运行。", "error"));
});

el.alwaysTop.addEventListener("change", () => {
  void invokeApp("set_always_on_top", { enabled: el.alwaysTop.checked })
    .then(() => setNote(el.alwaysTop.checked ? "悬浮窗已置顶。" : "悬浮窗已取消置顶。", "ok"))
    .catch(() => setNote("无法修改置顶状态；请确认悬浮窗仍在运行。", "error"));
});

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

el.endpointInput.textContent = settings.endpoints.input;
el.endpointLlm.textContent = settings.endpoints.llm;
el.endpointOutput.textContent = settings.endpoints.output;
el.refresh.addEventListener("click", () => void refreshStatus());

renderVolume(currentVolume);
loadAvatarSettings();
void loadAudioDevices();
void loadDesktopSettings();
void refreshStatus();
