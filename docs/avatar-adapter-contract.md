# Dounai 形象适配器契约 v1

> 对外稳定接口 · 语义层
>
> 本文只描述**语义**。Live2DViewerEX 的模型路径、motion 名、expId、端口等
> 全部属于适配器私有配置，不进入本契约，也不进入全局设置。

## 1. 语义集

### 1.1 情绪（12）

```text
neutral, joy, excitement, comfort, tenderness, calm,
sadness, apology, encouragement, surprise, frustration, anger
```

### 1.2 动作（9）

| id | 语境 | 典型使用 |
|---|---|---|
| `comfort` | 安慰、陪伴 | 用户难过、疲惫时 |
| `encourage` | 鼓励、打气 | 用户要面试、完成难事时 |
| `nod` | 点头、认可 | 简短肯定、确认 |
| `wave` | 挥手、打招呼 | 开场、告别 |
| `shy` | 害羞、被夸 | 用户夸赞、亲密表达 |
| `think` | 思考、停顿 | 需要认真回答时 |
| `laugh` | 笑 | 轻松、幽默的回答 |
| `surprise` | 惊讶 | 意外信息 |
| `apology` | 道歉 | 明确道歉场景 |

规则：

- 只能从规范集里选，不能新增语义 id；
- 无法判断时返回**空数组**，不要猜；
- 一条回答最多 2 个动作；
- `at` 只能是 `start` 或 `end`；
- `intensity` 为 0..1。

## 2. 事件

```ts
type AvatarSemanticEvent =
  | { type: "state"; state: "default" | "wakeup" | "thinking" | "talking" | "degraded"; at: number }
  | { type: "emotion"; emotion: AvatarEmotion | null; intensity: number; at: number }
  | { type: "action"; id: AvatarActionId; timing: "start" | "end"; intensity: number; at: number };
```

禁止字段：

```text
content, text, modelFile, motion, expId, lveUrl, url, .mtn
```

`prosody`、`parameter`、`motion` 是宿主内部扩展，不属于对外契约。

音频电平 `speech` 也是宿主内部事件，v1 不对外暴露。

## 3. 能力协商

```ts
interface AvatarCapabilitiesV1 {
  contractVersion: 1;
  emotions: AvatarEmotion[]; // 真正能渲染的情绪；空 = 不发表情
  actions: AvatarActionId[]; // 真正能渲染的动作；空 = 不接动作
  lipSync: "none" | "envelope" | "phoneme" | "vendor";
  parameterOverride: boolean;
  modelSwitch: boolean;
  maxRateHz: number;
  /** 可选：语音由宿主播放，还是交给适配器播放。 */
  audioPlayback?: "host" | "adapter";
}
```

- `emotions` / `actions` 表示**能渲染**，不是“能接受”；
- 未校准的适配器返回空数组；
- 宿主发给模型层的白名单 = `AVATAR_ACTIONS ∩ capabilities.actions`；
- 适配器能力变化后必须重新连接并重新协商。

## 4. 生命周期

```ts
const adapter: AvatarAdapterV1 = createAdapter();
const caps = await adapter.connect({ driverId: "x", config: privateConfig });
adapter.send({ type: "state", state: "talking", at: Date.now() });
await adapter.health();
await adapter.disconnect();
```

- `connect` 成功后才允许 `send`；
- `health` 不抛异常，不可用返回 `{ ok: false, detail }`；
- 单个适配器失败只能降级形象，不能影响聊天/语音；
- 外部适配器不实现 DOM mount。
- 可选内部接口（不属于 v1 第三方契约）：`AvatarOutput.playSpeech(audio)` / `stopSpeech()`。
  只有宿主确认适配器声明 `audioPlayback="adapter"` 且实现了该方法时才路由语音。

## 5. 第三方消息映射（v1 不实现加载器）

未来可把契约 1:1 映射成 loopback JSON：

```json
{"v":1,"type":"hello","adapter":{"id":"x","label":"X"},"capabilities":{"emotions":[],"actions":[],"lipSync":"none"}}
{"v":1,"type":"event","event":{"type":"action","id":"nod","timing":"start","intensity":0.6,"at":0}}
{"v":1,"type":"health"}
{"v":1,"type":"close"}
```

v1 只冻结契约与消息形状，不实现第三方进程插件加载、签名或市场。

## 6. 配置归属

```ts
interface DounaiSettings {
  avatarDriver: string;
  driverConfigs: Record<string, unknown>;
}
```

- `driverConfigs.lve` 只由 LVE 适配器解释；
- 不进入 core、不进入 `/v1/events` metadata、不进入全局公开文档示例；
- 模型路径、motion、expId 最多出现在 LVE 私有面板与本机日志。

## 7. v1 明确不做

- 第三方进程插件加载 / 插件市场；
- 内置 Live2D 渲染器（只留契约位置）；
- 逐帧口型 / 音频驱动参数；
- 自定义语义 id（用户只能映射，不能新增语义）。
