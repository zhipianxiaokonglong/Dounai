# Dounai 形象适配器 known issues

> 适用范围：Live2DViewerEX 适配器 + 语义契约 v1
> 最后更新：2026-11-29

## 1. LVE 能力边界

- LVE 官方 ExAPI 没有 `SetParameter`，所以 `lipSync` 固定为 `none`，不做逐帧口型。
- `SetModel` 只接受 `.model.json`，不认 Steam 工坊的 `.lpk`；工坊模型请使用
  `useCurrentModel=true`，由用户在 LVE 里选择。
- `StartMotion` 的模型槽位固定为 0；暂不支持多模型槽位。
- ExAPI 没有可靠的读回接口；「测试连接」只能验证 WebSocket 与命令发送，
  不能证明模型实际播放了某个 motion。
- `play_sound` 未启用；不要同时让 LVE 播音，避免双声。

## 2. 校准

- 未映射的语义动作/情绪不会进入能力，模型层不会收到白名单；这是有意的。
- 动作 `group:file` 形式在部分模型/版本上可能无效；面板同时提供 group 级映射。
  以实际试播为准，不猜测。
- 未内置 Haru profile；请在面板逐项试播确认后再保存，不要依赖猜测的映射。
- 模型清单只读 `.json`；不读取 `.lpk` 内部结构。

## 3. VTS / 第三方

- VTube Studio 适配器是实验脚手架，需要用户在 VTS 中开启 API 并授权 token；
  本机未完成实时验证，不接入默认流程。
- 音频电平属于宿主内部事件，v1 契约不对外；VTS 的逐帧口型需要后续独立的电平适配器接口。
- v1 不实现第三方进程插件加载器、插件市场、签名或 loopback 加载协议。
- 语义契约已冻结；第三方只能映射 9 个动作 / 12 个情绪，不能新增语义 id。

## 3.1 语音播放路线

- LVE 模式依赖 `PlaySound`；没有播放进度/结束回调，只能按时长估算。
- 不支持暂停/拖动/seek；只能停止后从头重播。
- 模型必须声明 `lip_sync: "true"`，且 motion 里不要有控制嘴部参数的关键帧；
  否则音频正常但嘴可能不动。
- Haru 原模型没有 `lip_sync`；A0 测试使用副本 `haru.lipsync.model.json`，不要改原文件。
- 工坊 `.lpk` 是否能口型未知。
- LVE 模式跟随 LVE 的输出设备/音量；Dounai 的设备设置不生效。
- 临时音频在 `%TEMP%\dounai-tts`，含对话语音；只在本地，下一次落盘时清理旧文件。

## 4. 配置与迁移

- 旧 `lve*` 顶层设置会在加载时迁移到 `driverConfigs.lve`，保存后不再写回。
- 旧版数字表情序号（expId）在迁移时清空；expId 与模型绑定，必须重新校准。
- 损坏的 localStorage 会回默认值，不崩溃。
- `driverConfigs` 是适配器私有区；全局设置页只展示 JSON，不解释字段。
- 换适配器时上游请求只应变化 `metadata.avatar_actions`，不应出现厂商字段。
