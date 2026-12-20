/**
 * 透明窗口区域点击穿透的前端掩码上报。
 *
 * 主进程只认 bit-packed 掩码：1 表示不透明（可交互），0 表示透明（穿透）。
 * 前端负责把各自的可见区域画到降采样网格上，再定期上报；即使内容没变也
 * 持续上报，兼作心跳——主进程超过 2 秒没收到掩码就恢复整窗穿透。
 *
 * 浏览器预览下没有 Tauri 桥接，本模块全部退化为无操作。
 */

import { invokeApp, listenAppEvent } from "./bridge.js";
import { loadSettings } from "./settings.js";

export interface ClickMask {
  width: number;
  height: number;
  /** bit-packed，行优先，低位在前。 */
  bits: Uint8Array;
}

/** 每轴网格上限，必须与主进程 click_through::MAX_GRID 一致。 */
const MAX_GRID = 256;
/** 默认上报间隔（毫秒）。 */
const DEFAULT_INTERVAL = 200;

/** 把 RGBA 的 alpha 通道转成不透明标记；阈值以下视为透明。 */
export function alphaToOpaque(data: Uint8ClampedArray, threshold = 24): Uint8Array {
  const pixels = data.length / 4;
  const opaque = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i += 1) {
    opaque[i] = data[i * 4 + 3]! >= threshold ? 1 : 0;
  }
  return opaque;
}

/**
 * 向外膨胀一格：模型边缘每帧微动，纯 alpha 掩码会让穿透状态反复翻转。
 * 膨胀让边缘更宽容，代价是透明区边缘约一格宽度不可穿透。
 */
export function dilateOpaque(opaque: Uint8Array, width: number, height: number): Uint8Array {
  const result = new Uint8Array(opaque);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!opaque[y * width + x]) continue;
      if (x > 0) result[y * width + x - 1] = 1;
      if (x + 1 < width) result[y * width + x + 1] = 1;
      if (y > 0) result[(y - 1) * width + x] = 1;
      if (y + 1 < height) result[(y + 1) * width + x] = 1;
    }
  }
  return result;
}

/** 不透明标记转 bit-packed 字节。 */
export function packOpaque(opaque: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(opaque.length / 8));
  for (let i = 0; i < opaque.length; i += 1) {
    if (opaque[i]) bytes[i >> 3]! |= 1 << (i & 7);
  }
  return bytes;
}

/** 把 RGBA 降采样数据打包成掩码；内部完成膨胀与 bit-packing。 */
export function packImageData(data: ImageData, threshold = 24): Uint8Array {
  const { width, height } = data;
  const opaque = alphaToOpaque(data.data, threshold);
  return packOpaque(dilateOpaque(opaque, width, height));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

type Timer = ReturnType<typeof globalThis.setInterval>;

export interface MaskReporter {
  report(): Promise<void>;
  stop(): void;
}

/**
 * 启动定期上报。capture 返回 null 表示当前没有可交互区域，此时上报空掩码。
 * 上报失败静默处理：穿透是增强能力，不能影响窗口本身。
 */
export function startMaskReporter(
  label: "main" | "l2d",
  capture: () => ClickMask | null,
  intervalMs = DEFAULT_INTERVAL,
): MaskReporter {
  const report = async (): Promise<void> => {
    const mask = capture();
    if (!mask || mask.width === 0 || mask.height === 0) return;
    if (mask.width > MAX_GRID || mask.height > MAX_GRID) return;
    try {
      await invokeApp("set_click_regions", {
        window: label,
        width: mask.width,
        height: mask.height,
        bits: toBase64(mask.bits),
      });
    } catch {
      // 主进程未启动或命令不可用时静默降级
    }
  };

  void report();
  const timer = windowTimer(report, Math.max(50, intervalMs));
  return {
    report,
    stop: () => clearInterval(timer),
  };
}

function windowTimer(report: () => Promise<void>, intervalMs: number): Timer {
  return globalThis.setInterval(() => void report(), intervalMs);
}

/** 启动时把本地设置同步给主进程；读不到设置时按默认启用处理。 */
export function syncClickThroughSetting(): void {
  void invokeApp("set_click_through_enabled", {
    enabled: loadSettings().clickThrough !== false,
  }).catch(() => undefined);
}

/** 设置窗口改动开关后广播，两个透明窗口各自同步给主进程。 */
export function watchClickThroughSetting(): void {
  listenAppEvent("dounai://click-through", (payload) => {
    void invokeApp("set_click_through_enabled", {
      enabled: payload !== false,
    }).catch(() => undefined);
  });
}
