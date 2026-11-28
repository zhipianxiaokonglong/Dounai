/**
 * Live2DViewerEX driver。
 *
 * 协议（ExAPI 官方文档 + 本机 2026.2.19 实测）：
 *   ws://127.0.0.1:<port>/api
 *   { "msg": <int>, "msgId": <int>, "data": ... }
 *
 * msg id 与字段：
 *   SetModel=13000          data {id:int, file:string}
 *   RemoveModel=13100       data int
 *   StartMotion=13200       data {id:int, type:0, mtn:string}
 *   SetExpression=13300     data {id:int, expId:int}
 *   ClearExpression=13302   data int
 *   PlaySound=13500         data {id, channel, volume, delay, loop, type, sound}
 *
 * 注意：LVE 的 `id` 是模型槽位（从 0 开始），不是模型名字；
 * `SetModel` 需要 .model.json 的绝对路径。
 */

import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarHealth,
  AvatarOutput,
  AvatarVendorMeta,
} from "./types.js";

const MSG = {
  SetModel: 13000,
  RemoveModel: 13100,
  StartMotion: 13200,
  SetExpression: 13300,
  ClearExpression: 13302,
  PlaySound: 13500,
  StopSound: 13501,
} as const;

const OPEN = 1;

export interface LveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
}

export type LveSocketFactory = (url: string) => LveSocket;

export interface LveOutputOptions {
  /** 完整 ws URL；优先于 port */
  url?: string;
  port?: number;
  /** 模型槽位，从 0 开始 */
  modelIndex?: number;
  /** .model.json 绝对路径；留空则不主动切模型 */
  modelFile?: string;
  /** emotion -> expId（int） */
  expressionMap?: Record<string, number>;
  /** AvatarState -> motion，例如 idle / tap / tap:haru_m_01.mtn */
  stateMotions?: Record<string, string>;
  /** talking 期间循环动作；默认 ["tap", "idle"] */
  talkingMotions?: string[];
  /** talking 动作间隔，默认 4000ms */
  talkingIntervalMs?: number;
  /** 语义动作 id -> motion；未配置的动作忽略 */
  actionMotions?: Record<string, string>;
  socketFactory?: LveSocketFactory;
  connectTimeoutMs?: number;
}

function defaultSocket(url: string): LveSocket {
  return new WebSocket(url) as unknown as LveSocket;
}

function readOptions(config: AvatarConfig): LveOutputOptions {
  return (config.options ?? {}) as LveOutputOptions;
}

export class LveOutput implements AvatarOutput {
  readonly meta: AvatarVendorMeta = {
    id: "lve",
    displayName: "Live2DViewerEX",
    description: "通过本地 ExAPI WebSocket 控制 LVE 模型/表情/动作",
    platforms: ["win"],
    transport: "ws",
  };

  private socket: LveSocket | null = null;
  private config: AvatarConfig | null = null;
  private options: LveOutputOptions = {};
  private modelIndex = 0;
  private connected = false;
  private messageId = 0;
  private talkingTimer: ReturnType<typeof setInterval> | null = null;
  private talkingIndex = 0;
  /** `at=end` 的动作等到本轮 talking 结束再播。 */
  private pendingEndActions: string[] = [];
  private lastSentMessage: { msg: number; msgId: number; data?: unknown } | null = null;
  private lastResponseMessage: unknown = null;
  private readonly listeners = new Set<(event: AvatarEvent) => void>();

  async connect(config: AvatarConfig): Promise<AvatarCapabilities> {
    this.stopTalkingLoop();
    this.config = config;
    this.options = readOptions(config);
    this.modelIndex = this.options.modelIndex ?? 0;

    const url = this.options.url ?? `ws://127.0.0.1:${this.options.port ?? 10086}/api`;
    const factory = this.options.socketFactory ?? defaultSocket;
    const socket = factory(url);
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(new Error(`LVE 连接超时：${url}`));
      }, this.options.connectTimeoutMs ?? 5_000);

      socket.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`LVE 连接失败：${url}`));
      });
      socket.addEventListener("close", () => {
        this.connected = false;
        this.stopTalkingLoop();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`LVE 连接关闭：${url}`));
        }
      });
      socket.addEventListener("message", (event) => this.handleMessage(event));
    });

    this.connected = true;
    if (this.options.modelFile) {
      this.sendMessage(MSG.SetModel, {
        id: this.modelIndex,
        file: this.options.modelFile,
      });
    }
    return this.capabilities();
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.stopTalkingLoop();
    this.talkingIndex = 0;
    this.pendingEndActions = [];
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
  }

  send(event: AvatarEvent): void {
    if (!this.connected) throw new Error("LVE 未连接");
    switch (event.type) {
      case "state": {
        if (event.state === "talking") {
          this.pendingEndActions = [];
          const motion = this.options.stateMotions?.talking;
          if (motion) this.startMotion(motion);
          this.startTalkingLoop();
          break;
        }
        this.stopTalkingLoop();
        this.flushEndActions();
        if (
          event.state === "default" ||
          event.state === "degraded" ||
          event.state === "thinking" ||
          event.state === "wakeup"
        ) {
          // 新回合/回合结束都先清上一轮临时表情，避免表情卡住。
          this.clearExpression();
        }
        const motion = this.options.stateMotions?.[event.state];
        if (motion) this.startMotion(motion);
        break;
      }
      case "emotion": {
        if (!event.emotion) {
          this.clearExpression();
          break;
        }
        const expId = this.options.expressionMap?.[event.emotion];
        if (typeof expId === "number") {
          this.sendMessage(MSG.SetExpression, { id: this.modelIndex, expId });
        }
        break;
      }
      case "model":
        this.options.modelFile = event.modelId;
        this.sendMessage(MSG.SetModel, { id: this.modelIndex, file: event.modelId });
        break;
      case "motion":
        this.startMotion(event.name);
        break;
      case "action": {
        const motion = this.options.actionMotions?.[event.id];
        if (!motion) break;
        if (event.timing === "end") {
          this.pendingEndActions.push(motion);
          break;
        }
        this.startMotion(motion);
        break;
      }
      default:
        // speech/prosody/parameter 需要 Phase 0 证明参数注入后再实现。
        break;
    }
  }

  onEvent(listener: (event: AvatarEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async health(): Promise<AvatarHealth> {
    if (this.socket && this.socket.readyState === OPEN && this.connected) {
      return { ok: true };
    }
    return { ok: false, detail: "LVE 未连接" };
  }

  private startMotion(motion: string): void {
    this.sendMessage(MSG.StartMotion, {
      id: this.modelIndex,
      type: 0,
      mtn: motion,
    });
  }

  private startTalkingLoop(): void {
    this.stopTalkingLoop();
    const motions = this.options.talkingMotions ?? ["tap", "idle"];
    if (motions.length === 0) return;
    const interval = this.options.talkingIntervalMs ?? 4_000;
    if (!Number.isFinite(interval) || interval <= 0) return;
    this.talkingTimer = setInterval(() => {
      if (!this.connected) {
        this.stopTalkingLoop();
        return;
      }
      const motion = motions[this.talkingIndex % motions.length];
      this.talkingIndex += 1;
      if (motion) this.startMotion(motion);
    }, interval);
  }

  private stopTalkingLoop(): void {
    if (this.talkingTimer !== null) {
      clearInterval(this.talkingTimer);
      this.talkingTimer = null;
    }
  }

  private flushEndActions(): void {
    if (this.pendingEndActions.length === 0) return;
    const pending = this.pendingEndActions.splice(0);
    for (const motion of pending) this.startMotion(motion);
  }

  private clearExpression(): void {
    this.sendMessage(MSG.ClearExpression, this.modelIndex);
  }

  /** 设置页调试面板：直接试一个 expId。 */
  debugExpression(expId: number): void {
    if (!this.connected) throw new Error("LVE 未连接");
    this.sendMessage(MSG.SetExpression, { id: this.modelIndex, expId });
  }

  /** 设置页调试面板：直接试一个 motion。 */
  debugMotion(motion: string): void {
    if (!this.connected) throw new Error("LVE 未连接");
    this.startMotion(motion);
  }

  lastSent(): { msg: number; msgId: number; data?: unknown } | null {
    return this.lastSentMessage;
  }

  lastResponse(): unknown {
    return this.lastResponseMessage;
  }

  private sendMessage(msg: number, data: unknown): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    this.messageId += 1;
    const body = data === undefined
      ? { msg, msgId: this.messageId }
      : { msg, msgId: this.messageId, data };
    this.lastSentMessage = body;
    socket.send(JSON.stringify(body));
  }

  private handleMessage(event: unknown): void {
    const raw = (event as { data?: unknown }).data;
    if (typeof raw !== "string") return;
    try {
      const parsed = JSON.parse(raw) as { msg?: number; data?: unknown };
      this.lastResponseMessage = parsed;
      if (parsed.msg === 10002) {
        for (const listener of this.listeners) {
          listener({ type: "motion", name: "model-event" });
        }
      }
    } catch {
      // 非 JSON 帧忽略，不影响聊天。
    }
  }

  private capabilities(): AvatarCapabilities {
    return {
      expressions: true,
      motions: true,
      parameterOverride: false,
      lipSync: "none",
      modelSwitch: true,
      sceneSwitch: false,
      prosody: false,
      maxRateHz: 30,
      platforms: ["win"],
      transport: "ws",
    };
  }
}
