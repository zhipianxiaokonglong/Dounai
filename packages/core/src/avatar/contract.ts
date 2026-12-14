/**
 * 对外形象语义契约（v1）。
 *
 * 边界（硬约束）：
 *  - 这里只有语义：状态 / 情绪 / 动作 / 语音时序；
 *  - 不出现模型路径、motion 名、expId、端口、WebSocket 地址或正文；
 *  - 厂商（LVE / VTS / 内置）只是适配器，私有配置留在 driverConfigs。
 *
 * 外部适配器实现 `AvatarAdapterV1`；宿主内部总线可以有额外事件，
 * 但转发给外部适配器前只保留 `AvatarSemanticEvent`。
 */

export const AVATAR_CONTRACT_VERSION = 1 as const;

export const AVATAR_EMOTIONS = [
  "neutral",
  "joy",
  "excitement",
  "comfort",
  "tenderness",
  "calm",
  "sadness",
  "apology",
  "encouragement",
  "surprise",
  "frustration",
  "anger",
] as const;

export type AvatarEmotion = (typeof AVATAR_EMOTIONS)[number];

/** 规范动作集；适配器只能映射这些 id，不能新增语义。 */
export const AVATAR_ACTIONS = [
  "comfort",
  "encourage",
  "nod",
  "wave",
  "shy",
  "think",
  "laugh",
  "surprise",
  "apology",
] as const;

export type AvatarActionId = (typeof AVATAR_ACTIONS)[number];

export type AvatarSemanticState =
  | "default"
  | "wakeup"
  | "thinking"
  | "talking"
  | "degraded"
  /** 电脑操作进行中 / 等待用户审批（P0 只扩展类型，渲染映射后续接入）。 */
  | "working"
  | "awaiting";

/** 对外只允许这三类事件。不含正文、路径、motion、expId、端口。 */
export type AvatarSemanticEvent =
  | { type: "state"; state: AvatarSemanticState; at: number }
  | { type: "emotion"; emotion: AvatarEmotion | null; intensity: number; at: number }
  | {
      type: "action";
      id: AvatarActionId;
      timing: "start" | "end";
      intensity: number;
      at: number;
    };

export interface AvatarCapabilitiesV1 {
  contractVersion: 1;
  /** 适配器真正能渲染的情绪；空数组表示不发表情。 */
  emotions: AvatarEmotion[];
  /** 适配器真正能渲染的语义动作；空数组表示不接动作。 */
  actions: AvatarActionId[];
  lipSync: "none" | "envelope" | "phoneme" | "vendor";
  parameterOverride: boolean;
  modelSwitch: boolean;
  maxRateHz: number;
  /** 可选：语音由宿主播放，还是交给适配器播放（v1 向后兼容）。 */
  audioPlayback?: "host" | "adapter";
}

export interface AvatarAdapterMeta {
  id: string;
  label: string;
  version: string;
}

export interface AvatarAdapterConfig {
  driverId: string;
  /** 适配器私有配置；宿主只透传，不解释。 */
  config?: unknown;
}

export interface AvatarAdapterV1 {
  readonly meta: AvatarAdapterMeta;
  connect(config: AvatarAdapterConfig): Promise<AvatarCapabilitiesV1>;
  send(event: AvatarSemanticEvent): void;
  health(): Promise<{ ok: boolean; detail?: string }>;
  disconnect(): Promise<void>;
}

/** 宿主发给上游的动作白名单 = 规范集 ∩ 适配器能力。 */
export function allowedActions(
  caps: Pick<AvatarCapabilitiesV1, "actions">,
  requested: readonly AvatarActionId[] = AVATAR_ACTIONS,
): AvatarActionId[] {
  const supported = new Set(caps.actions);
  return requested.filter((id) => supported.has(id));
}

/** 判断一个事件是否属于对外语义事件（用于总线过滤）。 */
export function isSemanticEvent(event: { type: string }): boolean {
  return (
    event.type === "state" ||
    event.type === "emotion" ||
    event.type === "action"
  );
}
