# Live2DViewerEX 协议探测记录

> 状态：**未完成实时探测**。本机 LVE 当前未运行；按开发计划不自动启动。
> 版本：`2026.2.19`（`bin/app_version`）
> 安装目录：`D:\steam\steamapps\common\Live2DViewerEX`

## 1. 静态证据

| 项 | 值 | 来源 |
|---|---|---|
| 版本 | `2026.2.19` | `bin/app_version` |
| `app_port` | `41891` | `bin/app_port` |
| InstanceManager 端口 | `10086` | `bin/instance.config` |
| WebSocket 库 | `bin/websocket-sharp.dll` | 文件存在 |
| ExAPI 库 | `bin/ext/ResourceMonitor/ExApiLib.dll` | 文件存在 |
| 默认模型 | `bin/start/haru/haru.model.json` | 文件存在 |
| Workshop | `D:\steam\steamapps\workshop\content\616720` | 目录 |
| 引擎 | Unity 6000.0.64f1 / Cubism SDK 5 / Spine 4.2 | 安装信息 |

`ExApiLib.dll` 中出现的连接模板：

```text
ws://127.0.0.1:{0}/app{1}
```

## 2. 已看到的 ExAPI 能力（静态字符串）

- `SetModel`
- `SetExpression`
- `ClearExpression`
- `NextExpression`
- `StartMotion`
- `RemoveModel`
- `RegisterModelEventListener`
- 消息字段：`type`、`subType`、`modelId`、`expId`、`data`、`msgs`

另有 `Assembly-CSharp.dll` 字符串：

- `play_sound`
- `change_model`
- `JsonUIController`

LVE `release_notes.en.txt` 提到：

> Added play and stop sound api for third-party TTS integration

这些只能证明“可能存在”，不能替代实时抓帧。

### 2.1 从 ExApiLib 反射得到的消息 id

通过 .NET 反射读取 `PavoStudio.ExApi.Msg` 常量：

| 常量 | 值 |
|---|---|
| `ShowTextBubble` | 11000 |
| `SetBackground` | 12000 |
| `Set360Background` | 12100 |
| `SetModel` | 13000 |
| `RemoveModel` | 13100 |
| `StartMotion` | 13200 |
| `SetExpression` | 13300 |
| `NextExpression` | 13301 |
| `ClearExpression` | 13302 |
| `SetPosition` | 13400 |
| `SetEffect` | 14000 |
| `AddEffect` | 14100 |
| `RemoveEffect` | 14200 |
| `SyncResourceMonitor` | 20000 |
| `RegisterModelEventListener` | 10000 |
| `OnModelEvent` | 10002 |

`ExClient.defaultPort = 10086`；`ExClient.Start(port, autoReconnect, keyValues)` 与
`ExClient.Send(string)` 是公开入口。`ModelEntity` 字段：`id / file / mtn / expId / type /
layer / posX / posY`。

`LveOutput` 目前按 `{ msg, data }` 发送，`data` 使用 `ModelEntity` 的 `id/mtn/expId` 字段；
实时抓帧后需确认外层是否还包含 `token/subType`。

## 3. 尚未确认

- [ ] 连接路径是 `/app0`、`/app1` 还是实例编号规则。
- [ ] 请求/响应/事件的完整 JSON schema。
- [ ] 是否存在逐帧参数注入（`ParamMouthOpenY` 等）。
- [ ] `play_sound` 的参数形态、是否驱动 LVE 口型、是否与 Dounai `<audio>` 双声。
- [ ] LVE 是否校验 WebSocket `Origin`；Tauri WebView 能否直连。
- [ ] 多实例、端口变化、LVE 重启后的重连行为。
- [ ] ExAPI / 第三方控制的 ToS 与商业使用限制。

## 4. 下一步探测步骤

1. 用户手动启动 Live2DViewerEX。
2. 读取 `bin/app_port`，尝试 `ws://127.0.0.1:<port>/app0`，再试 `/app1`。
3. 抓握手帧（`SyncData`、`SyncTraySetting` 等）。
4. 依次试：
   - `SetModel`
   - `SetExpression`
   - `ClearExpression`
   - `NextExpression`
   - `StartMotion`
   - `play_sound` / `stop_sound`（短 WAV）
5. 用 `ExApiLib` 公开方法或官方文档，不复制 LVE 二进制。
6. 结论写入本文件：
   - `full control`
   - `expression+motion only`
   - `display-only`

## 5. 约束

- 只连 `127.0.0.1`。
- 不自动启动 LVE。
- 不随产品分发 `ExApiLib.dll` / LVE 二进制 / 模型。
- 日志不记录对话正文、音频、模型全路径。
- 结论只对 `2026.2.19` 有效；driver 必须做版本/能力探测。
