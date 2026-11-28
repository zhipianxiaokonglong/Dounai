/**
 * 形象输出（AvatarOutput）契约。
 *
 * 这是 shell 的“脸”层：把回合状态、情绪、语音包络等语义事件交给
 * 内置 logo、Live2DViewerEX、VTS 等具体 driver。
 *
 * 约束：
 *  - 这里不出现任何厂商命令/参数名；厂商映射留在各自 driver；
 *  - 外部 driver 不实现 DOM mount；
 *  - 单个 driver 失败只能降级形象，不能影响聊天/语音。
 */

import type { Emotion, SpeechAnchor } from "@dounai/core";
import type { AvatarState } from "../types.js";

export type AvatarPlatform = "win" | "mac" | "linux";
export type AvatarTransport = "inproc" | "ws" | "http" | "osc" | "pipe";

export type AvatarLipSync = "none" | "amplitude" | "viseme";

export interface AvatarVendorMeta {
  id: string;
  displayName: string;
  description: string;
  platforms: AvatarPlatform[];
  transport: AvatarTransport;
}

export interface AvatarCapabilities {
  expressions: boolean;
  motions: boolean;
  parameterOverride: boolean;
  lipSync: AvatarLipSync;
  modelSwitch: boolean;
  sceneSwitch: boolean;
  prosody: boolean;
  maxRateHz: number;
  platforms: AvatarPlatform[];
  transport: AvatarTransport;
}

export interface AvatarConfig {
  /** driver 自己的 id，例如 logo / lve / vts */
  driverId: string;
  /** 外部 viewer 的模型 id；内置 driver 可忽略 */
  modelId?: string;
  /** emotion -> 厂商 expression/motion 名称 */
  expressionMap?: Record<string, string>;
  /** driver 私有配置，例如 LVE 安装目录、端口 */
  options?: Record<string, unknown>;
}

export type AvatarEvent =
  | { type: "state"; state: AvatarState; at: number }
  | { type: "emotion"; emotion: Emotion | null; intensity: number; at: number }
  | { type: "speech"; level: number; audioTime: number; viseme?: string; at?: number }
  | { type: "prosody"; anchors: SpeechAnchor[]; at: number }
  | {
      type: "action";
      /** 语义动作 id，由模型层动作白名单约束 */
      id: string;
      /** start：回答开始时；end：回答结束时 */
      timing: "start" | "end";
      intensity: number;
      at: number;
    }
  | { type: "model"; modelId: string; at?: number }
  | { type: "motion"; name: string; at?: number }
  | { type: "parameter"; id: string; value: number; at: number };

export interface AvatarHealth {
  ok: boolean;
  detail?: string;
}

export type AvatarEventListener = (event: AvatarEvent) => void;

export interface AvatarOutput {
  readonly meta: AvatarVendorMeta;
  connect(config: AvatarConfig): Promise<AvatarCapabilities>;
  disconnect(): Promise<void>;
  send(event: AvatarEvent): void;
  onEvent(listener: AvatarEventListener): () => void;
  health(): Promise<AvatarHealth>;
}
