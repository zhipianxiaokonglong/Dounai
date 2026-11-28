# Live2D 桌宠配置（实验）

> 状态：实验。Live2DViewerEX 的 ExAPI 协议仍在 Phase 0 探测；未连接时自动回退内置 Logo。

## 1. 支持的驱动

- **内置 Logo**：默认，始终可用。
- **Live2DViewerEX（实验）**：通过本地 WebSocket 控制 LVE 的模型/表情/动作。

## 2. 配置 LVE

1. 手动启动 Live2DViewerEX。
2. 打开 Dounai 设置 → 形象输出。
3. 驱动选择 `Live2DViewerEX（实验）`。
4. 填写 WebSocket 地址：
   - 默认：`ws://127.0.0.1:10086/api`
   - 若端口来自 `bin/app_port`（例如 `39358`），改为 `ws://127.0.0.1:39358/api`。
5. 可选填写 LVE 模型 JSON 绝对路径（例如 `D:\...\haru.model.json`）。
6. 保存后重开悬浮窗生效。

## 3. 行为

- 连接成功：状态/情绪/模型/动作通过语义事件发给 LVE。
- 连接失败/超时：自动回退内置 Logo，聊天、语音、历史不受影响。
- 默认音频仍由 Dounai 播放；LVE 不接管声音，避免双声。
- LVE 是否支持实时口型尚未确认；`LveOutput` 当前 `lipSync = "none"`。

## 4. 当前限制

- 未自动发现 Steam 安装目录 / `app_port`，需要手填地址。
- 未实现断线自动重连；LVE 重启后重开悬浮窗。
- LVE 消息字段基于 ExApiLib 静态证据，实时抓帧后可能调整。
- 不随产品分发 LVE / ExApiLib / 模型。

## 5. 排错

| 现象 | 可能原因 |
|---|---|
| 一直是 Logo | LVE 未启动、地址/端口不对、WebSocket 被 Origin/CSP 拦截 |
| 连接成功但模型不变 | 模型 ID 不对，或 LVE 版本协议不同 |
| 表情/动作不触发 | 模型没有对应 exp/motion，或映射未配置 |
| 双声 | 不应发生；若出现请确认没有启用 viewer 音频模式 |

实时协议结论见 `docs/avatar-lve-protocol.md`。
