# Live2DViewerEX 协议记录

> 状态：**实时探测已通过**（2026-11-28）
> 版本：`2026.2.19`（`bin/app_version`）
> 安装目录：`D:\steam\steamapps\common\Live2DViewerEX`
> 本次运行端口：`app_port` 动态分配为 `39358`；默认端口 `10086`。

## 1. 连接

官方 ExAPI WebSocket：

```text
ws://127.0.0.1:<port>/api
```

- `<port>` 取 `bin/app_port`；默认 `10086`，被占用时 LVE 会自动顺延。
- 不是 `/app0`、`/app1`；旧文档中的 `ws://127.0.0.1:{0}/app{1}` 是 ExApiLib 内部旧模板，不是 ExAPI 当前入口。
- 本机实测：Node 原生 WebSocket 直接连接成功，无 Origin 拒绝。
- Tauri WebView 直连尚未单独实测；CSP 已放行 `ws://127.0.0.1:*`。

## 2. JSON 结构

```json
{
  "msg": 13000,
  "msgId": 1,
  "data": { "id": 0, "file": "D:\\...\\haru.model.json" }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `msg` | int | 消息类型 |
| `msgId` | int | 请求标识，客户端自增 |
| `data` | any | 消息体；不同 msg 类型不同 |

## 3. 已验证消息

| msg | 名称 | data 形态 | 实测 |
|---|---|---|---|
| 10000 | Register Model Event Listener | 无 | 收到 `{msg:10000,msgId}` 回执 |
| 10002 | Receive Model Event | `{type,id,modelId,hitArea}` | 未触发 |
| 11000 | Display Bubble Text | `{id,text,choices,textFrameColor,textColor,duration}` | 未测 |
| 13000 | Set Model | `{id:int, file:string}` | **已实测，Haru 模型成功加载** |
| 13100 | Remove Model | `int`（模型槽位） | 未测 |
| 13200 | Trigger Motion | `{id:int, type:0, mtn:"group:motion"}` | **已实测发送** |
| 13300 | Set Expression | `{id:int, expId:int}` | **已实测发送** |
| 13301 | Next Expression | `int` | 未测 |
| 13302 | Clear Expression | `int` | **已实测发送** |
| 13400 | Set Position | `{id,posX,posY}` | 未测 |
| 13500 | Play Sound | `{id,channel,volume,delay,loop,type,sound}` | 未测 |
| 13501 | Stop Sound | `{id,channel}` | 未测 |
| 14000/14100/14200 | Effect | `int` | 未测 |

### 关键字段

- `id` 是**模型槽位**（从 0 开始），不是模型名字。
- `SetModel.file` 必须是 `.model.json` 的绝对路径。
- `SetExpression.expId` 是**整数**，不是表情文件名。
  - Haru 模型：`f01..f08` → `expId 0..7`。
- `StartMotion.mtn`：
  - `type=0` 时用 `group:motion`，例如 `tap:haru_m_01.mtn`；
  - 只给组名 `tap` / `idle` 也可以。
- `PlaySound` 支持绝对文件路径（`type=0`）或 base64（`type=1`），MP3/OGG/WAV。

## 4. 口型与参数注入

官方 API List **没有** `SetParameter` / `ParamMouthOpenY` 接口。
因此 LVE 第一版：

```text
lipSync = "none"
```

不承诺逐帧口型。若未来版本增加参数接口，再扩展 `LveOutput`。

## 5. 音频所有权

- 默认 Dounai 播放，LVE 只做状态/情绪/表情/动作。
- `play_sound` 已确认存在，但尚未实测是否驱动 LVE 自身口型、是否与 Dounai 双声。
- 在实测前不启用 `viewer` 音频模式。

## 6. 实测记录

```text
ws://127.0.0.1:39358/api
发送：{"msg":10000,"msgId":0}
收到：{"msg":10000,"msgId":0}
发送：{"msg":13000,"msgId":1,"data":{"id":0,"file":"...\\haru.model.json"}}
结果：LVE 窗口加载 Haru 模型
发送：{"msg":13300,"msgId":2,"data":{"id":0,"expId":0}}
发送：{"msg":13200,"msgId":3,"data":{"id":0,"type":0,"mtn":"tap:haru_m_01.mtn"}}
发送：{"msg":13302,"msgId":4,"data":0}
```

`tests/integration/lve-live.test.ts` 已用 `LveOutput` 跑通同一链路。

## 7. 待确认

- [ ] Tauri WebView 直连（当前 Node 直连已验证；CSP 已放行）。
- [ ] `play_sound` 是否驱动口型/双声。
- [ ] 多实例与端口变化后的重连。
- [ ] `RemoveModel` / `SetPosition` / `Effect` 的实际效果。
- [ ] ExAPI / 第三方控制的 ToS 与商业使用限制。

## 8. 约束

- 只连 `127.0.0.1`。
- 不随产品分发 `ExApiLib.dll` / LVE 二进制 / 模型。
- 日志不记录对话正文、音频、模型全路径。
- 结论只对 `2026.2.19` 有效；driver 必须做版本/能力探测。
