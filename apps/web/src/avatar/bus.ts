/**
 * 形象事件总线：去重、节流、过期帧丢弃与 driver fallback。
 *
 * main.ts 只向这里发语义事件，不直接操作具体 renderer。
 */

import type { Emotion } from "@dounai/core";
import type { AvatarState } from "./types.js";
import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarHealth,
  AvatarOutput,
  AvatarSemanticEvent,
} from "./output/types.js";

const ACTION_COOLDOWN_MS = 6_000;
const MAX_ACTIONS_PER_TURN = 2;

/**
 * 宿主内部事件 → 对外语义事件。
 *
 * 对外契约只有 state/emotion/action；内部 speech 是音频电平流，
 * 属于内置渲染器/未来的电平适配器，不进入厂商契约。
 */
function toSemantic(event: AvatarEvent): AvatarSemanticEvent | null {
  switch (event.type) {
    case "state":
      return {
        type: "state",
        state: event.state === "emotion" ? "talking" : event.state,
        at: event.at,
      };
    case "emotion":
    case "action":
      return event;
    default:
      return null;
  }
}

export interface AvatarBusOptions {
  /** 便于测试注入；默认 Date.now */
  now?: () => number;
}

export interface AvatarConnection {
  output: AvatarOutput;
  capabilities: AvatarCapabilities;
}

const MAX_PENDING = 32;

export class AvatarBus {
  private active = 0;
  private connected = false;
  private config: AvatarConfig | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly pending: AvatarEvent[] = [];
  private readonly listeners = new Set<(event: AvatarEvent) => void>();
  private readonly now: () => number;

  private lastState: AvatarState | null = null;
  private lastEmotion: { emotion: Emotion | null; intensity: number } | null = null;
  private lastSpeechAt = Number.NEGATIVE_INFINITY;
  private lastAudioTime = Number.NEGATIVE_INFINITY;
  private lastProsodyKey: string | null = null;
  private readonly lastActionAt = new Map<string, number>();
  private actionsThisTurn = 0;

  constructor(
    private readonly outputs: AvatarOutput[],
    options: AvatarBusOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /** 当前 driver；未连接时为 null。 */
  currentOutput(): AvatarOutput | null {
    return this.connected ? this.outputs[this.active] ?? null : null;
  }

  async connect(config: AvatarConfig): Promise<AvatarConnection | null> {
    this.config = config;
    this.lastState = null;
    this.lastEmotion = null;
    this.lastSpeechAt = Number.NEGATIVE_INFINITY;
    this.lastAudioTime = Number.NEGATIVE_INFINITY;
    this.lastProsodyKey = null;
    this.lastActionAt.clear();
    this.actionsThisTurn = 0;

    for (let index = 0; index < this.outputs.length; index += 1) {
      const output = this.outputs[index];
      if (!output) continue;
      try {
        const capabilities = await output.connect(config);
        this.activate(index, output);
        return { output, capabilities };
      } catch {
        // 继续尝试下一个 driver；全部失败由调用方决定是否显示提示。
      }
    }
    this.connected = false;
    return null;
  }

  send(event: AvatarEvent): boolean {
    if (!this.shouldSend(event)) return false;
    if (!this.connected) {
      this.pending.push(event);
      if (this.pending.length > MAX_PENDING) this.pending.shift();
      return false;
    }
    return this.dispatch(event);
  }

  onEvent(listener: (event: AvatarEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async health(): Promise<AvatarHealth> {
    const output = this.currentOutput();
    if (!output) return { ok: false, detail: "没有可用的形象 driver" };
    try {
      return await output.health();
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async disconnect(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    const output = this.currentOutput();
    this.connected = false;
    if (output) await output.disconnect().catch(() => undefined);
  }

  /** 重播/跳转后调用：允许 audioTime 从 0 重新开始。 */
  resetSpeechClock(): void {
    this.lastSpeechAt = Number.NEGATIVE_INFINITY;
    this.lastAudioTime = Number.NEGATIVE_INFINITY;
  }

  private activate(index: number, output: AvatarOutput): void {
    this.unsubscribe?.();
    this.active = index;
    this.connected = true;
    this.unsubscribe = output.onEvent((event) => {
      for (const listener of this.listeners) listener(event);
    });
    const queued = this.pending.splice(0, this.pending.length);
    for (const event of queued) this.dispatch(event);
  }

  private dispatch(event: AvatarEvent): boolean {
    const output = this.outputs[this.active];
    if (!output) return false;
    const payload = output.external ? toSemantic(event) : event;
    if (!payload) return false;
    try {
      // toSemantic 只返回 state/emotion/action，均可被内部 AvatarEvent 接收。
      output.send(payload as AvatarEvent);
      return true;
    } catch {
      // 单个 driver 失败只影响形象：异步切到下一个，不阻塞调用方。
      void this.failover();
      return false;
    }
  }

  private async failover(): Promise<void> {
    if (!this.config) return;
    const failed = this.active;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.connected = false;
    // 新 driver 需要重新接收当前状态，不能被上一轮的“已发送”去重挡住。
    this.lastState = null;
    this.lastEmotion = null;
    this.lastProsodyKey = null;
    this.lastActionAt.clear();
    this.actionsThisTurn = 0;
    for (let offset = 1; offset <= this.outputs.length; offset += 1) {
      const index = (failed + offset) % this.outputs.length;
      const output = this.outputs[index];
      if (!output) continue;
      try {
        await output.connect(this.config);
        this.activate(index, output);
        return;
      } catch {
        // 继续尝试下一个
      }
    }
  }

  private shouldSend(event: AvatarEvent): boolean {
    switch (event.type) {
      case "state": {
        if (event.state === "thinking" || event.state === "wakeup") {
          this.actionsThisTurn = 0;
        }
        if (this.lastState === event.state) return false;
        this.lastState = event.state;
        return true;
      }
      case "action": {
        if (this.actionsThisTurn >= MAX_ACTIONS_PER_TURN) return false;
        const key = event.id;
        const last = this.lastActionAt.get(key) ?? Number.NEGATIVE_INFINITY;
        const at = Number.isFinite(event.at) ? event.at : this.now();
        if (at - last < ACTION_COOLDOWN_MS) return false;
        this.lastActionAt.set(key, at);
        this.actionsThisTurn += 1;
        return true;
      }
      case "emotion": {
        if (
          this.lastEmotion &&
          this.lastEmotion.emotion === event.emotion &&
          this.lastEmotion.intensity === event.intensity
        ) {
          return false;
        }
        this.lastEmotion = { emotion: event.emotion, intensity: event.intensity };
        return true;
      }
      case "speech": {
        if (!Number.isFinite(event.audioTime)) return false;
        // 回放/重播时 audioTime 会回退，旧帧必须丢弃。
        if (event.audioTime < this.lastAudioTime) return false;
        const at = event.at ?? this.now();
        const maxRateHz = 30;
        if (at - this.lastSpeechAt < 1000 / maxRateHz) return false;
        this.lastSpeechAt = at;
        this.lastAudioTime = event.audioTime;
        return true;
      }
      case "prosody": {
        const key = JSON.stringify(event.anchors);
        if (this.lastProsodyKey === key) return false;
        this.lastProsodyKey = key;
        return true;
      }
      default:
        return true;
    }
  }
}
