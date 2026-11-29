# Live2D 桌宠配置

> 状态：LVE `2026.2.19` 已实测；产品接线包含自动端口发现、映射、状态提示、保存重连、断线重连。
> 平台：Windows（LVE 本身限制）。

## 1. 支持的驱动

- **内置 Logo**：默认，始终可用。
- **Live2DViewerEX**：本地 WebSocket（ExAPI）。

## 2. 首次配置

1. 手动启动 Live2DViewerEX。
2. 打开 Dounai 设置 → 形象输出。
3. 点 **「自动检测 LVE」**：
   - 通过 Steam 注册表 / `libraryfolders.vdf` 找到 AppID `616720`；
   - 读取 `bin/app_port`；
   - 自动填入 `ws://127.0.0.1:<port>/api`；
   - 自动填入默认 Haru 模型路径（若为空）。
4. 点 **「测试连接」**：
   - 成功会显示表情/动作/口型能力；
   - 失败会显示具体原因。
5. 驱动选择 `Live2DViewerEX`，保存。

保存后悬浮窗会立即断开旧连接并按新配置重连，不需要重开。

### 2.1 多模型

LVE 面板维护一个模型注册表：

- **添加本地模型**：输入 `.model.json` 绝对路径；可读取 motion/表情/`lip_sync`，保存后 Dounai 会 `SetModel` 切换。
- **添加工坊模型**：输入名称，创建 `current` profile；不会发送 `SetModel`，需要在 LVE 里手动选中对应模型。
- 每个模型独立保存动作/表情/状态/talking 映射，切换不会串。
- 未读取清单的模型可在动作/表情行使用「手动 motion / 手动 expId」输入。

`current` profile 的口型取决于模型自身是否声明 `lip_sync`，通常显示「未知」。

## 3. 校准面板

设置页只保留「展示器」下拉和一个适配器挂载点；LVE 的私有配置在 LVE 面板里：

1. **自动检测 LVE**：填入 `ws://127.0.0.1:<app_port>/api` 与默认模型。
2. **读取模型动作**：读取 `.model.json` 的 motion 分组与表情文件。
3. **语义动作 → motion**：9 个语义动作逐个下拉选择「不映射 / group / group:file」，每行可试播。
4. **情绪 → 表情**：12 个情绪选择表情文件；适配器连接时按清单顺序解析成 `expId`。
5. **测试连接**：显示当前能力（情绪数 / 动作数 / 口型）。关闭“使用当前模型”时会按 `modelFile` 执行 `SetModel`。
6. **保存形象设置**：写入 `driverConfigs.lve`，并请求悬浮窗重连。

每个模型 profile 有 `source`：

- `local`：连接时发送 `SetModel`，Dounai 负责切换；可读取清单/`lip_sync`。
- `current`：不发送 `SetModel`，使用 LVE 当前模型；工坊模型只能这样，请在 LVE 中手动选中对应模型。

`pinUrl` 默认关闭：连接前自动跟随 LVE 的 `app_port`；只有勾选「固定地址」才保留手填 URL。

其他模型请按自己的 motion group / expression 校准；未映射的动作和情绪**不会**进入能力，
模型层也就不会收到对应白名单。

`talking` 期间每 4 秒从循环动作里取一个；`default / degraded / thinking / wakeup` 会清除
上一轮临时表情，回答结束回 idle。

语义动作只在 OmniNexus 旁路开启时到达；`at=start` 立即播放，`at=end` 排队到本轮
`talking` 结束后再播。白名单来自 `AVATAR_ACTIONS ∩ 适配器能力`，不再直接取
`lveActionMotions` 的键；未校准 = 完全没有动作。

## 4. 调试

LVE 面板内提供：

1. 先点「测试连接」。
2. 每个动作行可「试播」；下方输入 motion 也可直接试动作。
3. 每个情绪行可「试播」。
4. 调试日志显示最近一次 `sent`，失败会显示原因。

这样不用聊天也能确认当前模型支持哪些表情/动作。

## 5. 语音播放路线

LVE 面板新增「语音播放」：

| 模式 | 谁出声 | 谁驱动口型 |
|---|---|---|
| Dounai 播放（默认） | Dounai `<audio>` | 无 |
| Live2DViewerEX 播放 | LVE `PlaySound` | LVE 内部按音量 |

- 默认 `dounai`，行为与旧版完全一致。
- 选择 LVE 后，TTS URL 会先经 Tauri `spool_tts_audio` 下载到 `%TEMP%\dounai-tts`，
  再发送 `13500 PlaySound`；不会同时播放本地 `<audio>`。
- 播放结束按音频时长 + 150ms 估算，调用 `notifyAudioEnded()`；新回合/勿扰/关闭会先
  `13501 StopSound`。
- 任一步失败（未连接、落盘失败、时长未知、PlaySound 失败）都会回退 Dounai 播放。
- `lip_sync` 由模型 JSON 决定；Haru 原模型没有该字段，需要复制模型并加
  `"lip_sync": "true"` 后在 LVE 里使用副本。面板会提示「已声明 / 未声明 / 未知」。
- 临时音频只保留在 `%TEMP%\dounai-tts`，下一次落盘时清理 10 分钟前的旧文件。

## 6. 运行表现

- 连接成功：悬浮窗顶部显示 **「Live2DViewerEX 已连接」**；内置 Logo 被卸载并弱化。
- 连接失败：显示 **「LVE 未连接，已回退 Logo」**；内置 Logo 恢复。
- 发消息：
  - `thinking` → `idle`
  - `talking` → `tap`
  - 情绪变化 → `SetExpression`
- LVE 关闭：自动回退 Logo。
- LVE 重开（端口可能变化）：每 5 秒重试，自动重新发现 `app_port` 并恢复连接。

## 7. 限制

- LVE 官方 ExAPI 没有 `SetParameter`，所以逐帧口型只能依赖 `PlaySound` 的模型
  `lip_sync`；没有该字段时 `lipSync = "none"`。
- 没有播放进度/结束回调，只能按时长估算；不支持暂停/拖动。
- 工坊 `.lpk` 无法读取/修改，是否支持口型未知。
- LVE ExAPI 没有模型列表/当前模型读回；本地模型填 `.model.json` 路径，工坊模型只能新建 current profile 并在 LVE 中手动选中。
- 不随产品分发 LVE / ExApiLib / 模型。

## 8. 排错

| 现象 | 处理 |
|---|---|
| 自动检测失败 | 确认 LVE 已启动一次、Steam 安装完整；也可手填 `ws://127.0.0.1:<app_port>/api` |
| 测试连接失败 | 检查 `bin/app_port` 是否变化、端口是否被防火墙拦截 |
| 显示已连接但模型不动 | 检查映射 JSON、模型 motion/expression 名称 |
| LVE 重启后短暂回退 | 等待 5–15 秒自动重连；后台会重新发现端口 |
| 一直是 Logo | 设置里驱动是否仍为 Logo；或 LVE 未运行 |
