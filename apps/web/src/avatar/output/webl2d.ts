/**
 * 内置 Live2D 窗口驱动（主窗口侧桥）。
 *
 * 架构：渲染全部发生在独立的 "l2d" Tauri 窗口（l2d.html）里；主窗口的
 * 这个驱动只做两件事：
 *   1. connect 时唤起 l2d 窗口，并等它加载模型后回报能力（dounai://l2d-caps）；
 *   2. send 时把宿主事件原样转发到 l2d 窗口（dounai://l2d-event）。
 *
 * `external` 保持 false：AvatarBus 才会转发 speech 电平流，l2d 窗口用
 * 它逐帧驱动 ParamMouthOpenY 口型（外部 LVE 拿不到这一路）。
 *
 * 窗口不存在/模型未加载时 connect 抛错，AvatarBus 自动回退内置 DOM 形象。
 */

import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarEventListener,
  AvatarHealth,
  AvatarOutput,
  AvatarVendorMeta,
} from "./types.js";
import type { Webl2dCapabilitiesPayload } from "./webl2d-config.js";

export const L2D_EVENT_CHANNEL = "dounai://l2d-event";
export const L2D_CAPS_CHANNEL = "dounai://l2d-caps";
export const L2D_CAPS_REQUEST_CHANNEL = "dounai://l2d-caps-request";
export const L2D_RELOAD_CHANNEL = "dounai://l2d-reload";

export interface Webl2dOutputOptions {
  connectTimeoutMs?: number;
  /** 便于测试注入 */
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen?: (event: string, handler: (payload: unknown) => void) => () => void;
  emit?: (event: string, payload?: unknown) => Promise<void>;
}

type InvokeFn = NonNullable<Webl2dOutputOptions["invoke"]>;
type ListenFn = NonNullable<Webl2dOutputOptions["listen"]>;
type EmitFn = NonNullable<Webl2dOutputOptions["emit"]>;

function firstPositive(value: unknown): number | null {
  return typeof value === "number" && value > 0 ? value : null;
}

interface WindowState {
  exists: boolean;
  visible: boolean;
}

export class Webl2dOutput implements AvatarOutput {
  readonly external = false;
  readonly meta: AvatarVendorMeta = {
    id: "webl2d",
    label: "内置 Live2D 窗口",
    version: "1",
    displayName: "内置 Live2D",
    description: "在独立透明窗口内用 pixi-live2d-display 渲染 Cubism 3/4/5 模型",
    platforms: ["win", "mac", "linux"],
    transport: "inproc",
  };

  private options: Webl2dOutputOptions = {};
  private connected = false;

  constructor(options: Webl2dOutputOptions = {}) {
    this.options = options;
  }
  private lastCaps: Webl2dCapabilitiesPayload | null = null;
  private readonly capsWaiters: Array<(caps: Webl2dCapabilitiesPayload) => void> = [];
  private unsubscribeCaps: (() => void) | null = null;

  async connect(config: AvatarConfig): Promise<AvatarCapabilities> {
    const raw =
      config.config && typeof config.config === "object"
        ? (config.config as { connectTimeoutMs?: unknown })
        : {};
    // 超时优先级：驱动私有配置 > 构造注入 > 默认
    const timeoutMs = firstPositive(raw.connectTimeoutMs) ?? firstPositive(this.options.connectTimeoutMs) ?? 8_000;
    // options 必须在取 invoke 前写入：注入的桥（测试/复用）存在 options 里
    this.options = { ...this.options, connectTimeoutMs: timeoutMs };
    const invoke = this.ensureInvoke();
    this.lastCaps = null;

    // l2d 窗口页面自己从 localStorage 读配置并加载模型；这里只负责拉起 + 等回报。
    await invoke("l2d_window_open");
    // 窗口可能早已存在且模型已加载完：主动要一次能力回报，否则只能干等到超时。
    // 监听注册本身是异步的，首帧事件可能被丢掉，因此按固定间隔重发，直到拿到回报。
    const capsPromise = this.waitForCaps(timeoutMs);
    let pokeTimer: ReturnType<typeof setTimeout> | null = null;
    const poke = (): void => {
      void this.emit()(L2D_CAPS_REQUEST_CHANNEL);
      pokeTimer = setTimeout(poke, 800);
    };
    poke();
    let caps: Webl2dCapabilitiesPayload;
    try {
      caps = await capsPromise;
    } finally {
      if (pokeTimer !== null) clearTimeout(pokeTimer);
    }
    this.connected = true;
    return this.toCapabilities(caps);
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.unsubscribeCaps?.();
    this.unsubscribeCaps = null;
    this.capsWaiters.splice(0).length = 0;
  }

  send(event: AvatarEvent): void {
    if (!this.connected) throw new Error("l2d 窗口未连接");
    void this.emit()(L2D_EVENT_CHANNEL, event);
  }

  onEvent(_listener: AvatarEventListener): () => void {
    // l2d 窗口目前不回发事件；保留接口一致性。
    return () => undefined;
  }

  async health(): Promise<AvatarHealth> {
    if (!this.connected) return { ok: false, detail: "l2d 窗口未连接" };
    try {
      const state = (await this.ensureInvoke()("l2d_window_state")) as WindowState;
      if (!state?.exists) {
        this.connected = false;
        return { ok: false, detail: "l2d 窗口已关闭" };
      }
      return { ok: true };
    } catch {
      return { ok: false, detail: "无法查询 l2d 窗口状态" };
    }
  }

  /** 设置面板保存后调用：让 l2d 窗口按新配置重载模型。 */
  async requestReload(): Promise<void> {
    if (!this.connected) return;
    await this.emit()(L2D_RELOAD_CHANNEL);
  }

  /** 最近一次收到的能力回报；设置面板调试用。 */
  capabilitiesSnapshot(): Webl2dCapabilitiesPayload | null {
    return this.lastCaps;
  }

  private waitForCaps(timeoutMs: number): Promise<Webl2dCapabilitiesPayload> {
    if (this.lastCaps) return Promise.resolve(this.lastCaps);
    return new Promise((resolve, reject) => {
      const listen = this.ensureListen();
      const timer = setTimeout(() => {
        this.removeWaiter(waiter);
        reject(new Error("l2d 窗口加载模型超时"));
      }, timeoutMs);
      const waiter = (caps: Webl2dCapabilitiesPayload): void => {
        clearTimeout(timer);
        resolve(caps);
      };
      this.capsWaiters.push(waiter);
      if (!this.unsubscribeCaps) {
        this.unsubscribeCaps = listen(L2D_CAPS_CHANNEL, (payload) => {
          const caps = this.parseCaps(payload);
          if (!caps) return;
          this.lastCaps = caps;
          const pending = this.capsWaiters.splice(0);
          for (const waiting of pending) waiting(caps);
        });
      }
    });
  }

  private removeWaiter(waiter: (caps: Webl2dCapabilitiesPayload) => void): void {
    const index = this.capsWaiters.indexOf(waiter);
    if (index >= 0) this.capsWaiters.splice(index, 1);
  }

  private parseCaps(payload: unknown): Webl2dCapabilitiesPayload | null {
    if (!payload || typeof payload !== "object") return null;
    const candidate = payload as Partial<Webl2dCapabilitiesPayload>;
    if (candidate.contractVersion !== 1 || typeof candidate.modelId !== "string") return null;
    return candidate as Webl2dCapabilitiesPayload;
  }

  private toCapabilities(caps: Webl2dCapabilitiesPayload): AvatarCapabilities {
    return {
      contractVersion: 1,
      actions: caps.actions as AvatarCapabilities["actions"],
      emotions: caps.emotions as AvatarCapabilities["emotions"],
      lipSync: "envelope",
      parameterOverride: true,
      audioPlayback: "host",
      modelSwitch: true,
      maxRateHz: caps.maxRateHz ?? 30,
      platforms: this.meta.platforms,
      transport: "inproc",
    };
  }

  private ensureInvoke(): InvokeFn {
    return this.options.invoke ?? defaultInvoke;
  }

  private ensureListen(): ListenFn {
    return this.options.listen ?? defaultListen;
  }

  private emit(): EmitFn {
    return this.options.emit ?? defaultEmit;
  }
}

/* ------------------------------------------------------------------ */
/* 默认 Tauri 桥；浏览器预览下抛错，由 AvatarBus 回退                  */
/* ------------------------------------------------------------------ */

interface TauriGlobalApi {
  core?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  event?: {
    listen?: (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>;
    emit?: (event: string, payload?: unknown) => Promise<unknown>;
  };
}

function tauri(): TauriGlobalApi | null {
  return (globalThis as { __TAURI__?: TauriGlobalApi }).__TAURI__ ?? null;
}

async function defaultInvoke(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  const api = tauri();
  const invoke = api?.core?.invoke ?? api?.invoke;
  if (!invoke) throw new Error("当前环境没有 Tauri 桥接");
  return invoke(command, args);
}

function defaultListen(
  event: string,
  handler: (payload: unknown) => void,
): () => void {
  const api = tauri();
  if (!api?.event?.listen) return () => undefined;
  let unlisten: (() => void) | undefined;
  void api
    .event.listen(event, (message) => handler(message.payload))
    .then((fn) => {
      unlisten = fn;
    })
    .catch(() => undefined);
  return () => unlisten?.();
}

async function defaultEmit(event: string, payload?: unknown): Promise<void> {
  const api = tauri();
  if (!api?.event?.emit) return;
  try {
    await api.event.emit(event, payload);
  } catch {
    // 事件失败不阻塞聊天；健康检查会在下一次轮询发现
  }
}
