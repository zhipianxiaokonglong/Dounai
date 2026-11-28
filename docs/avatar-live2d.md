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

## 3. 映射

设置页提供两个 JSON 输入框，默认值针对 Haru：

```json
{
  "default": "idle",
  "wakeup": "tap",
  "thinking": "idle",
  "talking": "tap",
  "emotion": "tap",
  "degraded": "idle"
}
```

```json
{
  "neutral": 0,
  "joy": 1,
  "excitement": 1,
  "comfort": 0,
  "tenderness": 0,
  "calm": 0,
  "sadness": 3,
  "apology": 3,
  "encouragement": 1,
  "surprise": 4,
  "frustration": 3,
  "anger": 3
}
```

- 动作值格式：`idle` / `tap` / `tap:haru_m_01.mtn`。
- 表情值是 Haru 的 `expId` 整数 0..7。
- JSON 非法时设置页会提示，不会保存。
- 其他模型请按模型自己的 motion group / expression 顺序调整。

## 4. 运行表现

- 连接成功：悬浮窗顶部显示 **「Live2DViewerEX 已连接」**；内置 Logo 被卸载并弱化。
- 连接失败：显示 **「LVE 未连接，已回退 Logo」**；内置 Logo 恢复。
- 发消息：
  - `thinking` → `idle`
  - `talking` → `tap`
  - 情绪变化 → `SetExpression`
- LVE 关闭：自动回退 Logo。
- LVE 重开（端口可能变化）：每 10 秒重试，自动重新发现 `app_port` 并恢复连接。
- 默认音频仍由 Dounai 播放，不会双声。

## 5. 限制

- LVE 官方 ExAPI 没有 `SetParameter`，所以 `lipSync = "none"`；目前不驱动逐帧口型。
- `play_sound` 尚未启用；不要同时让 LVE 播音。
- 模型列表目前只自动填 Haru 默认模型，Workshop 模型仍需手动填 `.model.json` 路径。
- 不随产品分发 LVE / ExApiLib / 模型。

## 6. 排错

| 现象 | 处理 |
|---|---|
| 自动检测失败 | 确认 LVE 已启动一次、Steam 安装完整；也可手填 `ws://127.0.0.1:<app_port>/api` |
| 测试连接失败 | 检查 `bin/app_port` 是否变化、端口是否被防火墙拦截 |
| 显示已连接但模型不动 | 检查映射 JSON、模型 motion/expression 名称 |
| LVE 重启后短暂回退 | 等待 10–30 秒自动重连；后台会重新发现端口 |
| 一直是 Logo | 设置里驱动是否仍为 Logo；或 LVE 未运行 |
