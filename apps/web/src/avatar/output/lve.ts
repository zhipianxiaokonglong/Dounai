/**
 * Live2DViewerEX driver（Phase 2 协议脚手架）。
 *
 * 消息 id 来自本机 ExApiLib 的 `PavoStudio.ExApi.Msg` 常量：
 *   SetModel=13000, RemoveModel=13100, StartMotion=13200,
 *   SetExpression=13300, NextExpression=13301, ClearExpression=13302
 *
 * 注意：LVE 当前未运行，握手/字段形态还没有实时抓帧确认；
 * 该 driver 默认只做状态/情绪/模型/动作，不承诺口型。
 */

import type { AvatarConfig, AvatarEvent, AvatarHealth, AvatarOutput, AvatarVendorMeta } from "./types.js";
import type { AvatarCapabilities } from "./types.js";

const MSG = {
  SetModel: 13000,
  RemoveModel: 13100,
  StartMotion: 13200,
  SetExpression: 13300,
  NextExpression: 13301,
  ClearExpression: 13302,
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
  /** 完整 ws URL；优先于 port/instance */
  url?: string;
  port?: number;
  instance?: number;
  modelId?: string;
  /** emotion -> expId；缺省直接用 emotion 名 */
  expressionMap?: Record<string, string>;
  /** AvatarState -> motion 名 */
  stateMotions?: Record<string, string>;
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
    description: "通过本地 ExAPI WebSocket 控制 LVE 模型/表情/动作（实验）",
    platforms: ["win"],
    transport: "ws",
  };

  private socket: LveSocket | null = null;
  private config: AvatarConfig | null = null;
  private options: LveOutputOptions = {};
  private modelId = "";
  private connected = false;
  private readonly listeners = new Set<(event: AvatarEvent) => void>();

  async connect(config: AvatarConfig): Promise<AvatarCapabilities> {
    this.config = config;
    this.options = readOptions(config);
    this.modelId = config.modelId ?? this.options.modelId ?? "";

    const url =
      this.options.url ??
      `ws://127.0.0.1:${this.options.port ?? 10086}/app${this.options.instance ?? 0}`;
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
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`LVE 连接关闭：${url}`));
        }
      });
      socket.addEventListener("message", (event) => {
        this.handleMessage(event);
      });
    });

    this.connected = true;
    if (this.modelId) {
      this.sendMessage(MSG.SetModel, { id: this.modelId });
    }
    return this.capabilities();
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }

  send(event: AvatarEvent): void {
    if (!this.connected) throw new Error("LVE 未连接");
    switch (event.type) {
      case "state": {
        const motion = this.options.stateMotions?.[event.state];
        if (motion) this.sendMessage(MSG.StartMotion, { id: this.modelId, mtn: motion });
        break;
      }
      case "emotion": {
        if (!event.emotion) {
          this.sendMessage(MSG.ClearExpression, { id: this.modelId });
          break;
        }
        const expId = this.options.expressionMap?.[event.emotion] ?? event.emotion;
        this.sendMessage(MSG.SetExpression, { id: this.modelId, expId });
        break;
      }
      case "model":
        this.modelId = event.modelId;
        this.sendMessage(MSG.SetModel, { id: event.modelId });
        break;
      case "motion":
        this.sendMessage(MSG.StartMotion, { id: this.modelId, mtn: event.name });
        break;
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

  private sendMessage(msg: number, data: unknown): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    socket.send(JSON.stringify({ msg, data }));
  }

  private handleMessage(event: unknown): void {
    const raw = (event as { data?: unknown }).data;
    if (typeof raw !== "string") return;
    try {
      const parsed = JSON.parse(raw) as { msg?: number; data?: unknown };
      // ModelEvent 目前只透传为 motion 占位；具体字段等 Phase 0 抓帧确认。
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
