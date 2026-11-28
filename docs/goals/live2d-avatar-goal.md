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

- [x] 记录本机 LVE 安装事实（版本 `2026.2.19`、`app_port=41891`、ExApiLib、WebSocket 库、日志证据）
- [x] 写入 `docs/avatar-lve-protocol.md`
- [ ] LVE 运行时连接 `/app0`、抓握手帧
- [ ] 验证 `SetModel / SetExpression / StartMotion / play_sound`
- [ ] 确认是否存在参数注入（`ParamMouthOpenY`）
- [ ] 确认 WebSocket Origin 校验与 Tauri WebView 直连可行性

> 当前 LVE 未运行，按计划不自动启动；实时探测等用户启动 LVE 后继续。

### Phase 1：AvatarOutput 抽象与 AvatarBus

- [x] `AvatarOutput / AvatarEvent / AvatarCapabilities / AvatarVendorMeta`
- [x] `DomAvatarOutput` 包装现有 `AvatarRenderer`
- [x] `FakeAvatarOutput` 测试替身
- [x] `AvatarBus`：状态/情绪去重、speech 30 Hz 节流、过期帧丢弃、fallback
- [x] `main.ts` 改用 AvatarBus，logo 行为保持不变
- [x] `avatar-output` / `avatar-bus` 单测（8 个新用例）
- [x] `docs/avatar-protocol.md`
- [ ] 设置页“形象输出”占位（Phase 2 与 LVE 配置一起做）

### Phase 2：LVE MVP

- [ ] 自动发现 LVE 安装目录 / `app_port`
- [ ] WebSocket 连接、握手、能力探测
- [ ] 模型列表 / 当前模型 / `SetModel`
- [ ] 情绪 → 表情/动作映射（可配置）
- [ ] 状态映射 `default/wakeup/thinking/talking/emotion/degraded`
- [ ] 健康检查、断线重连、错误提示与 logo 回退
- [ ] 设置页：形象输出、LVE 配置、测试连接、能力展示
- [ ] CSP / Rust WS 桥（仅在 WebView 直连失败时）

### Phase 3：真实口型与情绪时间轴

- [ ] Web Audio 包络（不接管 `<audio>` 输出）
- [ ] 30 Hz `speech` 事件带 `audioTime`
- [ ] logo 改用真实包络
- [ ] LVE 参数注入（若 Phase 0 证明可行）
- [ ] `intensity/prosody` 暴露给形象层
- [ ] 音频模式 `local` / `viewer`（默认 local，禁止双声）

### Phase 4：第二个厂商

- [ ] 内置 Web Live2D（优先）
- [ ] VTube Studio（公开 WebSocket API）
- [ ] VSeeFace / VMC（Rust OSC/UDP 桥）
- [ ] 至少两个 driver 共用同一 `AvatarOutput` / `AvatarEvent`

### Phase 5：发布与文档

- [ ] `docs/avatar-live2d.md`
- [ ] `docs/avatar-protocol.md`
- [ ] `docs/avatar-vendor-matrix.md`
- [ ] 安装包 / 启动器模型 pack 描述
- [ ] 许可证 / ToS / 回滚说明

## 总体验收

- [ ] LVE 未启动时，Dounai 正常聊天，形象回退 logo。
- [ ] LVE 启动后能连接、读模型、切模型。
- [ ] 至少 3 种情绪触发对应表情/动作。
- [ ] LVE 重启后能重连；失败有明确提示。
- [ ] 不出现双声；默认本地音频模式不变。
- [ ] 真实口型能力按 Phase 0 结论实现或明确标注不支持。
- [ ] core 中无 LVE / 厂商参数名。
- [ ] 第二个 driver 复用同一接口。
- [ ] 测试、typecheck、boundaries、build 全部通过。
- [ ] 日志不含对话、音频、密钥、模型全路径。

## 当前下一步

1. 用户在需要时启动 Live2DViewerEX，完成 Phase 0 实时握手/命令探测。
2. 根据探测结论实现 `LveOutput`（Phase 2），先只做状态 + 情绪 + 表情/动作。
3. Phase 2 完成后再做真实音频包络（Phase 3）。

## 命令

```powershell
npm test
npm run typecheck
npm run build
```
