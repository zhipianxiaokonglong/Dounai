/**
 * 形象输出（AvatarOutput）——宿主内部接口。
 *
 * 对外契约在 `@dounai/core` 的 `avatar/contract.ts`：
 *  - `AvatarAdapterV1` 只接受三类语义事件；
 *  - 这里在它之上补充宿主内部的 `onEvent`、显示用 meta 与兼容事件；
 *  - `AvatarBus` 对外部适配器只转发语义事件，内置渲染器可继续用扩展事件。
 */

import type {
  AvatarActionId,
  AvatarAdapterConfig,
  AvatarAdapterMeta,
  AvatarAdapterV1,
  AvatarCapabilitiesV1,
  AvatarEmotion,
  AvatarSemanticEvent,
} from "@dounai/core";
import type { SpeechAnchor } from "@dounai/core";
import type { AvatarState } from "../types.js";

export type {
  AvatarActionId,
  AvatarAdapterConfig,
  AvatarAdapterMeta,
  AvatarAdapterV1,
  AvatarCapabilitiesV1,
  AvatarEmotion,
  AvatarSemanticEvent,
};

export type AvatarPlatform = "win" | "mac" | "linux";
export type AvatarTransport = "inproc" | "ws" | "http" | "osc" | "pipe";

/** v1 的 lipSync + 旧适配器仍在使用的兼容值。 */
export type AvatarLipSync =
  | AvatarCapabilitiesV1["lipSync"]
  | "amplitude"
  | "viseme";

export interface AvatarVendorMeta extends AvatarAdapterMeta {
  displayName: string;
  description: string;
  platforms: AvatarPlatform[];
  transport: AvatarTransport;
}

/**
 * 宿主看到的适配器能力 = v1 能力 + 可选显示字段。
 * `expressions` / `motions` 仅用于旧 UI 兼容；新代码应使用
 * `emotions.length` / `actions.length`。
 */
export interface AvatarCapabilities
  extends Omit<AvatarCapabilitiesV1, "lipSync"> {
  lipSync: AvatarLipSync;
  platforms?: AvatarPlatform[];
  transport?: AvatarTransport;
  /** @deprecated use emotions.length */
  expressions?: boolean;
  /** @deprecated use actions.length */
  motions?: boolean;
  sceneSwitch?: boolean;
  prosody?: boolean;
}

export interface AvatarConfig extends AvatarAdapterConfig {
  /** 外部 viewer 的模型 id；内置 driver 可忽略 */
  modelId?: string;
  /** 旧路径：emotion -> 厂商 expression/motion 名称 */
  expressionMap?: Record<string, string>;
  /** 旧路径：driver 私有配置 */
  options?: Record<string, unknown>;
}

/**
 * 宿主内部事件 = 三类语义事件 + 内置渲染扩展。
 * `state` 允许 `emotion` 兼容态；转发给外部适配器时会收敛到语义状态。
 * `speech` 是内部音频电平流，不属于对外契约。
 */
export type AvatarEvent =
  | { type: "state"; state: AvatarState; at: number }
  | { type: "emotion"; emotion: AvatarEmotion | null; intensity: number; at: number }
  | {
      type: "action";
      id: AvatarActionId;
      timing: "start" | "end";
      intensity: number;
      at: number;
    }
  | { type: "speech"; level: number; audioTime: number; viseme?: string; at?: number }
  | { type: "prosody"; anchors: SpeechAnchor[]; at: number }
  | { type: "model"; modelId: string; at?: number }
  | { type: "motion"; name: string; at?: number }
  | { type: "parameter"; id: string; value: number; at: number };

export interface AvatarHealth {
  ok: boolean;
  detail?: string;
}

export type AvatarEventListener = (event: AvatarEvent) => void;

/** 适配器播放语音时需要的私有参数（只传给实现了 playSpeech 的适配器）。 */
export interface SpeechAudio {
  /** 绝对文件路径；适配器自己决定怎么用 */
  path: string;
  durationMs: number;
  volume: number;
}

export interface AvatarOutput
  extends Omit<AvatarAdapterV1, "meta" | "connect" | "send"> {
  readonly meta: AvatarVendorMeta;
  connect(config: AvatarConfig): Promise<AvatarCapabilities>;
  /** 宿主内部事件；对外部适配器由 AvatarBus 过滤为三类语义事件。 */
  send(event: AvatarEvent): void;
  onEvent(listener: AvatarEventListener): () => void;
  /** true = 外部适配器；总线只转发三类语义事件。 */
  readonly external?: boolean;
  /** 可选：适配器自己播放语音（LVE PlaySound）。 */
  playSpeech?(audio: SpeechAudio): Promise<boolean>;
  /** 可选：停止适配器语音。 */
  stopSpeech?(): Promise<void>;
}
