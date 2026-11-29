# Live2D 桌宠开发目标

> 分支：`dev`（从 `main@cea9f0b` 创建）
> 设计来源：`Dounai-Live2D桌宠开发计划-Live2DViewerEX-2026-11-28.md`
> 更新时间：2026-11-28

## 一句话目标

让 Dounai 的形象层支持 Live2D 桌宠，首个外部适配为 Live2DViewerEX（LVE），同时保留 logo / 后续内置 Live2D / VTS 等多厂商扩展能力；**Live2D 是 shell 的形象输出层，不是第四个上游服务**。

## 非目标

- 不做第四个上游 HTTP 服务。
- 不把渲染塞进 MoodVoice / OmniNexus。
- 不承诺 LVE 逐帧口型，除非协议探测证明可行。
- 不一次性接五家厂商。
- 不自动安装或静默启动 LVE。
- 不改现有聊天、语音、历史、降级行为。

## 分支与发布策略

- 所有 Live2D 开发只进 `dev` 分支。
- `main` 保持当前稳定版本，不合并、不强推、不改写历史。
- `dev` 通过 PR 或人工评审后再合并到 `main`。
- 每个阶段独立提交，提交信息带 `avatar:` 前缀。

## 阶段与进度

### Phase 0：LVE ExAPI 协议探测

- [x] 记录本机 LVE 安装事实（版本 `2026.2.19`、`app_port`、ExApiLib、WebSocket 库、日志证据）
- [x] 写入 `docs/avatar-lve-protocol.md`
- [x] LVE 运行时连接 `/api`、确认 JSON 结构 `{msg,msgId,data}`
- [x] 验证 `SetModel / SetExpression / StartMotion / ClearExpression`
- [x] 确认无 `SetParameter` / `ParamMouthOpenY`：`lipSync = none`
- [x] Node 直连验证；Tauri WebView 直连已实测（Dounai WebView2 到 LVE 的 WS 连接）
- [ ] `play_sound` 是否驱动 LVE 口型 / 是否双声

> 2026-11-28 已实测：`ws://127.0.0.1:<app_port>/api`，Haru 模型加载成功。

### Phase 1：AvatarOutput 抽象与 AvatarBus

- [x] `AvatarOutput / AvatarEvent / AvatarCapabilities / AvatarVendorMeta`
- [x] `DomAvatarOutput` 包装现有 `AvatarRenderer`
- [x] `FakeAvatarOutput` 测试替身
- [x] `AvatarBus`：状态/情绪去重、speech 30 Hz 节流、过期帧丢弃、fallback
- [x] `main.ts` 改用 AvatarBus，logo 行为保持不变
- [x] `avatar-output` / `avatar-bus` 单测（9 个新用例）
- [x] `docs/avatar-protocol.md`
- [x] 设置页「形象输出」：logo / LVE、WebSocket 地址、模型 id

### Phase 2：LVE MVP

- [x] 自动发现 LVE 安装目录 / `app_port`
- [x] WebSocket 连接与消息映射（基于官方 ExAPI + 本机实测）
- [x] 实时握手 / 回执 / 能力探测（`msg/msgId` 回执）
- [x] 模型 `SetModel`（`id` 槽位 + `.model.json` 路径）
- [x] 情绪 → `SetExpression` / `ClearExpression`（expId 可由配置映射）
- [x] 状态 → `StartMotion`（可配置）
- [x] talking 期间持续动作（`talkingMotions`，默认每 4s）
- [x] 回合结束 / 新回合清理表情与定时器
- [x] 设置页调试面板：expId 0..7、motion、sent/recv
- [x] 按模型用 JSON 覆盖 state/talking/expression 映射
- [x] 健康检查与 logo 回退
- [x] Node 直连 + `LveOutput` 真实链路测试
- [x] 断线自动重连（重开 LVE 后自动发现新端口并恢复）
- [x] 设置页：形象输出、自动检测、LVE 地址、模型 JSON 路径、状态动作/情绪表情映射
- [x] 设置页“测试连接 / 能力展示”
- [x] 保存后自动重连，不需要重开悬浮窗
- [x] 连接状态提示 / LVE 激活时弱化内置 Logo
- [x] CSP 放行 `ws://127.0.0.1:*` 与 Tauri IPC
- [x] Rust WS 桥：WebView 直连已通过，暂不需要

### Phase 3：真实口型与情绪时间轴

- [x] Web Audio 包络（`captureStream` + AnalyserNode，不接管 `<audio>`）
- [x] 30 Hz `speech` 事件带 `audioTime`
- [x] logo 改用真实包络，失败回退正弦
- [x] LVE 参数注入结论：官方 API 无 `SetParameter`，`lipSync="none"`
- [x] `intensity/prosody` 暴露给形象层
- [ ] 音频模式 `local` / `viewer`（默认 local，禁止双声）

### Phase 4：第二个厂商

- [ ] 内置 Web Live2D（优先）
- [x] VTube Studio driver 脚手架（公开 WebSocket API，未实时验证）
- [ ] VSeeFace / VMC（Rust OSC/UDP 桥）
- [x] 两个 driver（Dom + LVE）共用同一 `AvatarOutput` / `AvatarEvent`
- [x] 产品层 driver registry：`AVATAR_DRIVERS`，main 不再写 LVE 专用 if
- [x] 模型层旁路 `final.actions` 解析（可选字段，旧帧无影响）
- [x] `AvatarBus` action 事件 + LVE `actionMotions` 映射（start 即时 / end 排队）
- [x] 语义契约 v1：12 情绪 / 9 动作 / `AvatarAdapterV1` / `allowedActions`
- [x] 设置迁移：顶层 `lve*` → `driverConfigs.lve`，保存不写回
- [x] LVE 能力协商：未校准的动作/情绪不进入白名单
- [x] LVE 私有校准面板 + `lve_model_manifest` + profile + `useCurrentModel`
- [x] 动作冷却（同 id 6s、每轮最多 2 个）与宿主调试计数
- [x] 设置页只挂载适配器面板，不再有全局 LVE 字段
- [x] 语音播放路线：Dounai / LVE `PlaySound`，失败回退宿主
- [x] TTS 落盘 `spool_tts_audio`，只允许回环 URL，10s/20MB 限制
- [x] LVE audioPlayback 能力协商、口型 `lip_sync` 检测、试听按钮
- [x] A0：Haru 副本 + `lip_sync` + PlaySound 实测嘴动
- [ ] S2 人工校准：≥4 种动作实际可区分（需人机测试）
- [ ] VTS 接入设置页 + token 授权 + 实时验证（阻塞）

### Phase 5：发布与文档

- [x] `docs/avatar-live2d.md`（校准面板）
- [x] `docs/avatar-adapter-contract.md`（对外语义契约）
- [x] `docs/known-issues.md`
- [x] `docs/avatar-protocol.md`
- [x] `docs/avatar-vendor-matrix.md`
- [ ] 安装包 / 启动器模型 pack 描述
- [ ] 许可证 / ToS / 回滚说明

## 测试报告

见 `docs/avatar-test-report.md`：文字/图像/语音/长文本四组全线用例 + LVE 表情/动作可视化对比。

## 总体验收

- [x] LVE 未启动时，Dounai 正常聊天，形象回退 logo。
- [x] LVE 启动后能连接、切模型（Haru 实测）。
- [x] 至少 3 种情绪触发对应表情/动作（默认映射 + Haru expId 实测）。
- [x] LVE 重启后能重连；失败有明确提示。
- [x] 不出现双声；默认本地音频模式不变。
- [x] 真实口型能力按 Phase 0 结论实现或明确标注不支持。
- [x] core 中无 LVE / 厂商参数名。
- [x] 第二个 driver 复用同一接口。
- [x] 测试、typecheck、boundaries、build 全部通过。
- [ ] 日志不含对话、音频、密钥、模型全路径（持续审计）。

## 当前下一步

1. 在 OmniNexus `/settings` 打开「动作旁路」，用 `probe` 验证后，选一条真实回答检查 LVE
   的 `start/end` 动作。
2. P1-2：扫描 LVE 默认/Workshop 模型，设置页显示模型名称与能力；当前只自动填 Haru。
2. P1-3：安装 VTube Studio 后，把 `VtsOutput` 接入设置页并做 token 授权/实时验证。
3. P2：`play_sound` 实测、内置 Web Live2D、VMC、模型 pack/ToS。
4. 持续审计日志不含对话正文、音频、密钥、模型全路径。

## 命令

```powershell
npm test
npm run typecheck
npm run build
```
