# Core / UI 解耦改造任务清单

> 依据：`Dounai-总装逻辑与UI同库耦合-问题分级与改造建议-2026-11-28.md`
> 更新：2026-11-28

## P0

- [x] **P0-1** `packages/core`：contracts / ports / orchestrator / upstream
- [x] **P0-2** 依赖规则与 DOM-free core tsconfig
  - `scripts/check-boundaries.mjs` 接入 `typecheck` / `build`
- [x] **P0-3** 结构化 Notice / 错误码 / `audioRef` + `MediaResolver`
  - core 不再生成用户可见文案
  - `TurnSnapshot` 不再携带 `audioUrl` / `modality`
- [x] **P0-4** `apps/web` / `apps/desktop` 拆分
  - Web：DOM、视图、avatar、本地适配器
  - Desktop：`apps/desktop/src-tauri`

## P1

- [x] **P1-1** `SessionStore` / `CatalogPort` 端口化
  - Orchestrator 持有 `sessionId`、`newSession()`、提示词目录缓存
  - UI 不再读写 `localStorage.session_id`
  - UI 不再直连 adapters 查询目录
- [x] **P1-1b** `prompt_stale` 由 core 返回结构化 notice
- [x] **P1-2** `TurnSnapshot` 类型收窄
  - `emotion/contentType/intent` 使用契约联合类型
  - 移除 `audioUrl` / `modality`
  - Notice / audioRef 结构化
- [x] **P1-3** UI 控制器拆分（第一阶段）
  - session store、history store、media resolver、notices 从 `main.ts` 拆出
  - 隐藏窗口停止轮询；失败退避；清理旧音频
- [ ] **P1-4** 把 `main.ts` 剩余编排抽成 `ChatController`（下一阶段）

## P2

- [x] **P2-1** 集成测试不再假绿
  - 未就绪使用 `ctx.skip()`
- [x] **P2-2** UI 纯逻辑测试
  - `notices`、`history`、`session-controller`
- [x] **P2-3** 历史与音频生命周期（本地方案）
  - 只持久化文本与标签，最多 200 条/会话
  - 不持久化音频 URL；恢复时标注「音频未保留」
- [x] **P2-4** 安全与产物自检
  - `docs/security-bff.md`
  - `npm run check:security`
  - `npm run verify:artifacts`
- [x] **P2-5** 跨仓库契约漂移校验
  - `npm run check:contracts` 对比 Dounai / OmniNexus / MoodVoice 的 12 类情绪
  - 任一仓库不存在时跳过，单仓库检出也能通过

## 验收命令

```powershell
npm test
npm run typecheck
npm run build
cargo test --release --manifest-path apps/desktop/src-tauri/Cargo.toml
npm run check:security
npm run check:contracts
npm run verify:artifacts
```

## 未完成项说明

- **P1-4**：`main.ts` 仍是 UI 入口，负责 DOM 绑定与事件；纯状态已下沉。继续抽控制器属于行为等价重构，建议单独 PR。
- **F-03 BFF**：本轮只做威胁模型与自检，不把 8101/8102/8103 暴露到公网。
- **F-05 旧 exe**：`D:\Program\DounaiUI\dounai.exe` 保留但 `verify:artifacts` 会提示为旧包；当前验收请用仓库根目录 `dounai.exe`。
