# Avatar 全线测试报告

> 日期：2026-11-28
> 分支：`dev`
> 场景：输入 → OmniNexus → MoodVoice → Live2DViewerEX 动作

## 1. 环境

| 模块 | 版本 / 状态 |
|---|---|
| input | 0.2.1 · `127.0.0.1:8101` |
| OmniNexus | 0.3.4 · `127.0.0.1:8102` |
| MoodVoice | 1.0.0 · `127.0.0.1:8103` · DeepSeek TTS |
| Live2DViewerEX | 2026.2.19 · `ws://127.0.0.1:53930/api` |
| LVE 模型 | Haru (`haru.model.json`) |

## 2. 全线用例

`tests/integration/avatar-fullchain-live.test.ts`

| 组 | 输入 | 结果 | 耗时 |
|---|---|---|---|
| 文字 | 一句情绪文本 | 文本 + 情绪 + WAV 可下载 + LVE 状态/情绪/动作 | 4.2s |
| 图像 | 1x1 PNG + 文字说明 | 图像事件 → LLM → TTS → LVE | 3.8s |
| 语音 | 先由 TTS 生成语音，再交给 input ASR | ASR → LLM → TTS → LVE | 5.0s |
| 长文本 | 200+ 字 | LLM → TTS → 音频 → LVE | 44.1s |

全部通过。

## 3. LVE 动作可视化验证

直接向 LVE 发送：

```text
SetModel(13000) → Haru
SetExpression(13300, expId=3) → 难过表情
SetExpression(13300, expId=0) → 默认表情
StartMotion(13200, mtn="tap") → 动作
```

逐次截取 LVE 窗口并做 64×64 像素采样对比：

| 对比 | 差异像素（/4096） | 结论 |
|---|---|---|
| 默认 vs exp3 | 1333 | 表情明显变化（嘴角/眉眼） |
| 默认 vs exp0 | 1371 | 表情恢复 |
| exp0 vs motion | 1733 | 动作+口型变化 |

截图：

```text
C:\Users\Uanium\AppData\Local\Temp\opencode\lve-base.png
C:\Users\Uanium\AppData\Local\Temp\opencode\lve-exp3.png
C:\Users\Uanium\AppData\Local\Temp\opencode\lve-exp0.png
C:\Users\Uanium\AppData\Local\Temp\opencode\lve-motion.png
```

目视确认：exp3 为难过表情，motion 为张嘴/姿态变化。

## 4. 直接协议测试

`tests/integration/lve-live.test.ts`：

- 连接 `/api`
- `SetModel` Haru
- `SetExpression` / `ClearExpression`
- `StartMotion`
- 断开后 `health=false`

通过。

## 5. 产品接线测试

| 场景 | 结果 |
|---|---|
| `lve_discover` 读取 Steam / `app_port` | 返回 `ws://127.0.0.1:50240/api` 与 Haru 路径 |
| 设置页自动检测 | 地址自动填入，不需要手填 |
| 默认配置连接 | 状态显示「Live2DViewerEX 已连接」，内置 Logo 卸下/弱化 |
| 关闭 LVE | 回退 Logo，Dounai 不崩溃 |
| 重开 LVE（端口变化） | 10–30 秒内自动发现新端口并恢复连接 |
| 保存设置 | 通过 `dounai://avatar-settings` 事件立即重连 |
| Tauri WebView 直连 | Dounai WebView2 网络进程直接连到 LVE `29358`，无代理 |
| 默认映射 | state/emotion 映射已随连接传入，不再只有 SetModel |
| standing talking 动作 | `talkingMotions` 每 4s 循环；离开 talking 清理定时器 |
| 回合结束 | `default/degraded/thinking/wakeup` 发送 ClearExpression 并回 idle |
| 调试面板 | 设置页可试 expId 0..7、motion，并显示 sent/recv |
| 语义动作 | 解析 `final.actions`，过滤非法/重复；LVE `actionMotions` 映射 |
| 动作时序 | `start` 立即 `StartMotion`；`end` 排队到本轮 talking 结束后播放 |
| JSON 校验 | 非法状态/表情/talking 配置不保存并提示 |
| Driver registry | `main.ts` 不再写 `if driver === "lve"`，新增 driver 只需注册 descriptor |
| talking 定时器单测 | 30s 假时钟验证：持续动作、离开停止、无重复 timer |

## 6. 单元/回归

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm test`（全上游运行） | 27 文件通过 + 1 个 live 文件跳过；232 passed，6 skipped |
| `npm test`（无上游服务） | 211 passed，24 skipped（live 用例按环境启用） |
| Avatar 相关单测 | 25 个通过 |
| `DOUNAI_LIVE_ACTIONS=1` | 真实 OmniNexus 往返：发送 `avatar_actions`，解析 `final.actions` |

## 7. 已知限制

- LVE 官方 API 没有 `SetParameter`，所以 `lipSync="none"`；目前是表情/动作，不是逐帧口型。
- 长文本 TTS 偶发厂商超时；测试已对长文本增加一次重试。
- `play_sound` 未启用，默认仍由 Dounai 播放，避免双声。
- VTS 仍只是 driver 脚手架，未接入设置页；本机未安装 VTS，无法实时验证。
