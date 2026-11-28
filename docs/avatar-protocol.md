# 形象输出协议（AvatarOutput）

> 状态：Phase 1 已落地，代码在 `apps/web/src/avatar/`
> 目标：让 logo、Live2DViewerEX、VTube Studio、内置 Web Live2D 共用一套语义事件。

## 位置

```text
Dounai shell
├─ 聊天 / 回合状态
├─ 窗口 / 托盘 / 热键
└─ AvatarOutput
   ├─ DomAvatarOutput（内置 logo）
   ├─ LveOutput（Phase 2 实验）
   ├─ VtsOutput（Phase 4）
   └─ WebLive2DOutput（Phase 4）
```

Live2D 不是 input/llm/output 之外的第四个数据服务，而是 shell 的呈现层。

## 接口

```ts
interface AvatarOutput {
  readonly meta: AvatarVendorMeta;
  connect(config: AvatarConfig): Promise<AvatarCapabilities>;
  disconnect(): Promise<void>;
  send(event: AvatarEvent): void;
  onEvent(listener: (event: AvatarEvent) => void): () => void;
  health(): Promise<AvatarHealth>;
}
```

能力协商：

```ts
interface AvatarCapabilities {
  expressions: boolean;
  motions: boolean;
  parameterOverride: boolean;
  lipSync: "none" | "amplitude" | "viseme";
  modelSwitch: boolean;
  sceneSwitch: boolean;
  prosody: boolean;
  maxRateHz: number;
  platforms: Array<"win" | "mac" | "linux">;
  transport: "inproc" | "ws" | "http" | "osc" | "pipe";
}
```

## 语义事件

```ts
type AvatarEvent =
  | { type: "state"; state: AvatarState; at: number }
  | { type: "emotion"; emotion: Emotion | null; intensity: number; at: number }
  | { type: "speech"; level: number; audioTime: number; viseme?: string }
  | { type: "prosody"; anchors: SpeechAnchor[]; at: number }
  | { type: "model"; modelId: string; at?: number }
  | { type: "motion"; name: string; at?: number }
  | { type: "parameter"; id: string; value: number; at: number };
```

厂商命令、参数名（如 `ParamMouthOpenY`、`expId`）只允许出现在 driver 内部，不得进入 `packages/core` 或 `AvatarBus`。

## AvatarBus

`AvatarBus` 负责：

- `state` / `emotion` 只在变化时下发；
- `speech` 以 30 Hz 节流；
- `audioTime` 回退的旧帧丢弃（重播/暂停安全）；
- driver 连接失败时按顺序 fallback；
- 运行中发送失败时异步切换下一个 driver；
- 连接前的事件最多排队 32 条，连接成功后补发；
- 反向上报事件统一转发给 UI 监听者。

## 音频所有权

第一版默认 Dounai 播放：

- Dounai `<audio>` 负责播放、重播、音量、输出设备；
- 形象层只接收 `speech.level`；
- LVE 的 `play_sound` 在 Phase 0 验证前不启用，避免双声。

## 降级

```text
用户选择 LVE → 连接失败
  → 回退内置 logo
  → 聊天/语音/历史不受影响
  → 只显示形象不可用提示
```

## 测试

- `tests/avatar-output.test.ts`：连接、能力、事件、健康检查。
- `tests/avatar-bus.test.ts`：去重、30 Hz 节流、旧帧丢弃、fallback、排队补发。

## 后续

- Phase 2：`LveOutput` + 设置页。
- Phase 3：真实音频包络与 `prosody`。
- Phase 4：第二个 driver 验证抽象。
