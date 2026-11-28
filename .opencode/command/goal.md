---
description: 继续 Dounai Live2D 桌宠开发目标（仅 dev 分支）
agent: build
---

# Dounai Live2D Avatar Goal

> 目标文档：`docs/goals/live2d-avatar-goal.md`
> 设计依据：`C:\Users\Uanium\Desktop\项目文档\Dounai-Live2D桌宠开发计划-Live2DViewerEX-2026-11-28.md`
>
> 当前分支：`dev`。**不要修改 `main`。**

## 工作方式

1. 先读目标文档的「进度」与「下一步」。
2. 只做当前未完成的最小阶段；不要一次性接多家厂商。
3. 保持现有聊天、语音、历史、降级行为不变；形象失败不得影响对话。
4. 每次改动必须：
   - `npm test`
   - `npm run typecheck`
   - `npm run build`
5. 完成后更新目标文档的进度，并提交到 `dev` 分支。

## 边界

- 不新增第四个上游 HTTP 服务。
- 不把 Live2D 塞进 MoodVoice / OmniNexus。
- core 中不出现厂商名、LVE/VTS 参数名。
- 不自动启动 Live2DViewerEX。
- 不提交 LVE 二进制、模型或密钥。
