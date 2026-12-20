/**
 * 独立设置窗口。
 *
 * 悬浮窗只保留人格/模型与对话；输入层、模型层、语音层的配置入口，
 * 以及音频输出、音量、勿扰、置顶集中在这里。
 *
 * 密钥约定不变：设置窗口只打开各模块自带的管理界面，不读取、不存储密钥。
 */

import { InputAdapter, LLMAdapter, OutputAdapter } from "@dounai/core";
import { loadSettings, saveSettings, normalizeComputerSettings } from "./settings.js";
import { emitAppEvent, invokeApp, openModuleAdmin } from "./bridge.js";
import { ComputerBridge, type HotkeyItemData } from "./computer-bridge.js";
import { createHttpClient } from "./transport.js";
import { loadLauncherEndpoints } from "./runtime.js";
import {
  AVATAR_DRIVERS,
  getAvatarDriver,
  type AvatarDriverSettingsContext,
} from "../avatar/drivers.js";
import { parseJsonObject as parseConfigObject } from "./avatar-json.js";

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
  avatarDriverSettings: must<HTMLElement>("avatar-driver-settings"),
  avatarConfigJson: must<HTMLTextAreaElement>("avatar-config-json"),
  avatarConfigSave: must<HTMLButtonElement>("avatar-config-save"),
  avatarConfigReload: must<HTMLButtonElement>("avatar-config-reload"),
  avatarDebugJson: must<HTMLElement>("avatar-debug-json"),
  avatarNote: must<HTMLElement>("avatar-note"),
  dnd: must<HTMLInputElement>("dnd"),
  alwaysTop: must<HTMLInputElement>("always-top"),
  clickThrough: must<HTMLInputElement>("click-through"),
  computerEnabled: must<HTMLInputElement>("computer-enabled"),
  computerPolicy: must<HTMLSelectElement>("computer-policy"),
  computerReadonly: must<HTMLInputElement>("computer-readonly"),
  computerDexkitUrl: must<HTMLInputElement>("computer-dexkit-url"),
  computerCursorThreshold: must<HTMLInputElement>("computer-cursor-threshold"),
  computerNote: must<HTMLElement>("computer-note"),
  hotkeyList: must<HTMLElement>("hotkey-list"),
  hotkeyResetAll: must<HTMLButtonElement>("hotkey-reset-all"),
  hotkeyNote: must<HTMLElement>("hotkey-note"),
  note: must<HTMLElement>("page-note"),
};

const settings = loadSettings();
// 与悬浮窗共用一份 localStorage；设置页可能先于悬浮窗打开，故这里也应用一次清单。
if (settings.endpointMode !== "manual") {
  const launcher = await loadLauncherEndpoints();
  settings.endpoints = { ...settings.endpoints, ...launcher.endpoints };
  if (launcher.dexkitUrl) {
    settings.computer = { ...settings.computer, dexkitUrl: launcher.dexkitUrl };
  }
  saveSettings(settings);
}
const http = createHttpClient();
const input = new InputAdapter(settings.endpoints.input, http);
const llm = new LLMAdapter(settings.endpoints.llm, http);
const output = new OutputAdapter(settings.endpoints.output, http);

let currentDevice = settings.outputDevice ?? "";
let currentVolume = clampVolume(settings.audioVolume ?? 1);
/** 适配器设置面板的清理函数；重渲染前必须调用，避免重复监听/泄漏连接。 */
let disposeDriverSettings: (() => void) | null = null;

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

function renderDriverSelect(): void {
  el.avatarDriver.replaceChildren();
  for (const driver of AVATAR_DRIVERS) {
    el.avatarDriver.appendChild(new Option(driver.label, driver.id));
  }
  el.avatarDriver.value = settings.avatarDriver || "logo";
}

function driverConfig(): unknown {
  return settings.driverConfigs[settings.avatarDriver] ?? {};
}

async function saveDriverConfig(config: unknown): Promise<void> {
  settings.driverConfigs[settings.avatarDriver] = config;
  saveSettings(settings);
  el.avatarConfigJson.value = JSON.stringify(config, null, 2);
  await emitAppEvent("dounai://avatar-settings", settings);
}

function renderDriverSettings(): void {
  const descriptor = getAvatarDriver(settings.avatarDriver);
  disposeDriverSettings?.();
  disposeDriverSettings = null;
  el.avatarDriverSettings.replaceChildren();
  el.avatarDriverSettings.hidden = !descriptor?.renderSettings;
  el.avatarConfigJson.value = JSON.stringify(driverConfig(), null, 2);
  if (!descriptor) {
    el.avatarNote.textContent = `未知展示器：${settings.avatarDriver}`;
    el.avatarNote.dataset.tone = "error";
    return;
  }
  if (!descriptor.renderSettings) {
    el.avatarNote.textContent = `${descriptor.label} 没有额外设置。`;
    el.avatarNote.dataset.tone = "ok";
    return;
  }
  el.avatarNote.textContent = `${descriptor.label} 的配置只属于当前适配器；保存后会请求悬浮窗重连。`;
  el.avatarNote.dataset.tone = "";
  const ctx: AvatarDriverSettingsContext = {
    getDriverConfig: () => driverConfig(),
    saveDriverConfig: async (config) => {
      await saveDriverConfig(config);
      el.avatarNote.textContent = `${descriptor.label} 设置已保存，正在请求悬浮窗重连。`;
      el.avatarNote.dataset.tone = "ok";
    },
    setNote: (message, tone = "info") => {
      el.avatarNote.textContent = message;
      el.avatarNote.dataset.tone = tone === "info" ? "" : tone;
    },
  };
  const cleanup = descriptor.renderSettings(el.avatarDriverSettings, ctx);
  disposeDriverSettings = typeof cleanup === "function" ? cleanup : null;
}

async function saveDriverSelection(): Promise<void> {
  settings.avatarDriver = el.avatarDriver.value;
  saveSettings(settings);
  renderDriverSettings();
  await emitAppEvent("dounai://avatar-settings", settings);
}

async function saveDriverJson(): Promise<void> {
  const parsed = parseConfigObject<Record<string, unknown>>(el.avatarConfigJson.value);
  if (!parsed.ok) {
    el.avatarNote.textContent = `适配器配置 JSON 无效：${parsed.error}`;
    el.avatarNote.dataset.tone = "error";
    return;
  }
  await saveDriverConfig(parsed.value);
  renderDriverSettings();
  el.avatarNote.textContent = "适配器私有配置已保存。";
  el.avatarNote.dataset.tone = "ok";
}

function renderAvatarDebug(): void {
  try {
    const raw = localStorage.getItem("dounai.avatar.debug");
    if (!raw) {
      el.avatarDebugJson.textContent = "暂无数据";
      return;
    }
    el.avatarDebugJson.textContent = JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    el.avatarDebugJson.textContent = "调试数据损坏";
  }
}

function loadAvatarSettings(): void {
  renderDriverSelect();
  renderDriverSettings();
  renderAvatarDebug();
  window.setInterval(renderAvatarDebug, 2_000);
}

el.avatarDriver.addEventListener("change", () => void saveDriverSelection());
el.avatarConfigSave.addEventListener("click", () => void saveDriverJson());
el.avatarConfigReload.addEventListener("click", () => {
  el.avatarConfigJson.value = JSON.stringify(driverConfig(), null, 2);
  renderDriverSettings();
});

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
/* 电脑操作能力配置（T2）                                               */
/* ------------------------------------------------------------------ */

const computerBridge = new ComputerBridge();
let hotkeyItems: HotkeyItemData[] = [];
let recordingCleanup: (() => void) | null = null;

function setComputerNote(message: string, tone: "ok" | "error" | "info" = "info"): void {
  el.computerNote.textContent = message;
  el.computerNote.dataset.tone = tone === "info" ? "" : tone;
}

function setHotkeyNote(message: string, tone: "ok" | "error" | "info" = "info"): void {
  el.hotkeyNote.textContent = message;
  el.hotkeyNote.dataset.tone = tone === "info" ? "" : tone;
}

function renderComputerSettings(): void {
  const config = normalizeComputerSettings(settings.computer);
  el.computerEnabled.checked = config.enabled;
  el.computerPolicy.value = config.policyMode;
  el.computerReadonly.checked = config.readonly;
  el.computerDexkitUrl.value = config.dexkitUrl;
  el.computerCursorThreshold.value = String(config.cursorThresholdPx);
}

async function applyComputerSettings(): Promise<void> {
  settings.computer = normalizeComputerSettings({
    enabled: el.computerEnabled.checked,
    policyMode: el.computerPolicy.value as typeof settings.computer.policyMode,
    readonly: el.computerReadonly.checked,
    dexkitUrl: el.computerDexkitUrl.value,
    cursorThresholdPx: Number(el.computerCursorThreshold.value),
  });
  saveSettings(settings);
  renderComputerSettings();
  await emitAppEvent("dounai://computer-settings", settings.computer);
  if (!computerBridge.isAvailable()) {
    setComputerNote("已保存到本地（当前不在桌面应用中，未同步到监督者）。", "ok");
    return;
  }
  try {
    await computerBridge.setMode(settings.computer.policyMode);
    await computerBridge.setReadonly(settings.computer.readonly);
    await computerBridge.setDexkitUrl(settings.computer.dexkitUrl);
    await computerBridge.setCursorThreshold(settings.computer.cursorThresholdPx);
    setComputerNote("电脑操作设置已保存并生效。", "ok");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setComputerNote(`已保存到本地，但同步监督者失败：${message}`, "error");
  }
}

el.computerEnabled.addEventListener("change", () => void applyComputerSettings());
el.computerPolicy.addEventListener("change", () => void applyComputerSettings());
el.computerReadonly.addEventListener("change", () => void applyComputerSettings());
el.computerDexkitUrl.addEventListener("change", () => void applyComputerSettings());
el.computerCursorThreshold.addEventListener("change", () => void applyComputerSettings());

function uiKeyName(event: KeyboardEvent): string {
  const key = event.key;
  if (key === " ") return "Space";
  if (key === "Escape") return "Esc";
  if (key.length === 1) return key.toUpperCase();
  if (/^F\d{1,2}$/i.test(key)) return key.toUpperCase();
  const map: Record<string, string> = {
    Tab: "Tab",
    Enter: "Enter",
    Backspace: "Backspace",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
  };
  return map[key] ?? key;
}

function stopRecording(): void {
  recordingCleanup?.();
  recordingCleanup = null;
}

function beginHotkeyRecording(action: string): void {
  stopRecording();
  setHotkeyNote("请按下新的热键组合（至少一个修饰键，Esc 取消）…");
  const handler = (event: KeyboardEvent): void => {
    if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      stopRecording();
      setHotkeyNote("已取消录制。");
      renderHotkeys(hotkeyItems);
      return;
    }
    const parts: string[] = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    if (event.metaKey) parts.push("Win");
    parts.push(uiKeyName(event));
    stopRecording();
    void computerBridge
      .setHotkey(action, parts.join("+"))
      .then((items) => {
        hotkeyItems = items;
        renderHotkeys(items);
        setHotkeyNote("热键已更新并立即生效。", "ok");
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setHotkeyNote(`热键设置失败：${message}`, "error");
        void loadHotkeys();
      });
  };
  window.addEventListener("keydown", handler, true);
  recordingCleanup = () => window.removeEventListener("keydown", handler, true);
}

function renderHotkeys(items: HotkeyItemData[]): void {
  el.hotkeyList.replaceChildren();
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = computerBridge.isAvailable()
      ? "暂无热键数据。"
      : "当前不在桌面应用中，无法读取/修改全局热键。";
    el.hotkeyList.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "hotkey-row";
    const label = document.createElement("span");
    label.className = "hotkey-row__label";
    label.textContent = item.label;
    const kbd = document.createElement("kbd");
    kbd.textContent = item.accel;
    const error = document.createElement("span");
    error.className = "hotkey-row__error";
    error.textContent = item.error ?? "";
    const record = document.createElement("button");
    record.type = "button";
    record.className = "btn btn--ghost";
    record.textContent = "录制";
    record.addEventListener("click", () => beginHotkeyRecording(item.action));
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "btn btn--ghost";
    reset.textContent = "恢复默认";
    reset.title = `默认：${item.defaultAccel}`;
    reset.addEventListener("click", () => {
      void computerBridge
        .resetHotkey(item.action)
        .then((next) => {
          hotkeyItems = next;
          renderHotkeys(next);
          setHotkeyNote("已恢复默认热键。", "ok");
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setHotkeyNote(`恢复默认失败：${message}`, "error");
          void loadHotkeys();
        });
    });
    row.append(label, kbd, error, record, reset);
    el.hotkeyList.appendChild(row);
  }
}

async function loadHotkeys(): Promise<void> {
  hotkeyItems = await computerBridge.listHotkeys();
  renderHotkeys(hotkeyItems);
}

el.hotkeyResetAll.addEventListener("click", () => {
  void computerBridge
    .resetHotkey(undefined)
    .then((next) => {
      hotkeyItems = next;
      renderHotkeys(next);
      setHotkeyNote("全部热键已恢复默认。", "ok");
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      setHotkeyNote(`恢复默认失败：${message}`, "error");
      void loadHotkeys();
    });
});

/* ------------------------------------------------------------------ */
/* 桌面行为                                                            */
/* ------------------------------------------------------------------ */

async function loadDesktopSettings(): Promise<void> {
  try {
    const native = await invokeApp<{
      do_not_disturb: boolean;
      always_on_top: boolean;
      click_through: boolean;
    }>("get_settings");
    el.dnd.checked = Boolean(native.do_not_disturb);
    el.alwaysTop.checked = Boolean(native.always_on_top);
    el.clickThrough.checked = native.click_through !== false;
  } catch {
    el.dnd.checked = Boolean(settings.doNotDisturb);
    el.alwaysTop.checked = true;
    el.clickThrough.checked = settings.clickThrough !== false;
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

el.clickThrough.addEventListener("change", () => {
  const enabled = el.clickThrough.checked;
  settings.clickThrough = enabled;
  saveSettings(settings);
  // 主进程直接改状态；同时广播让两个透明窗口的掩码逻辑同步（本窗口自身已同步）。
  void invokeApp("set_click_through_enabled", { enabled })
    .then(() => emitAppEvent("dounai://click-through", enabled))
    .then(() => setNote(enabled ? "透明区域点击穿透已开启。" : "透明区域点击穿透已关闭。", "ok"))
    .catch(() => setNote("无法修改点击穿透；请确认悬浮窗仍在运行。", "error"));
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
renderComputerSettings();
void loadHotkeys();
void loadAudioDevices();
void loadDesktopSettings();
void refreshStatus();
