# 形象厂商支持矩阵

> 状态：Phase 1 / Phase 2 脚手架 / Phase 3 包络已落地；实时能力以 Phase 0 探测为准。
> 更新时间：2026-11-28

| 厂商/方式 | 传输 | 当前代码 | 模型 | 表情/动作 | 口型 | 平台 | 状态 |
|---|---|---|---|---|---|---|---|
| 内置 Logo | inproc | `DomAvatarOutput` | — | — | amplitude（包络） | Win/Mac/Linux | 可用 |
| Live2DViewerEX | 本地 WebSocket | `LveOutput` | 已实测（Haru） | 已实测 | none（官方无参数接口） | Windows | 可用 |
| 内置 Web Live2D | 进程内 JS/WebGL | 未实现 | — | — | 可做 | 全平台 | 计划 |
| VTube Studio | WebSocket | `VtsOutput`（脚手架） | 待实测 | 待实测 | 参数注入 | Win/Mac | 实验 |
| VSeeFace / VMC | OSC/UDP | 未实现 | — | — | 参数/骨骼 | Windows | 计划 |
| Warudo | HTTP/WS | 未实现 | — | — | 视 API | Windows | 计划 |
| PNGTuber/Spine | 各异 | 未实现 | — | — | 视实现 | 全平台 | 计划 |

## 当前约束

- 第一版只做 LVE + 内置 logo。
- LVE 未连接时必须回退 logo，聊天/语音/历史不受影响。
- 默认音频由 Dounai 播放；LVE 的 `play_sound` 在 Phase 0 验证前不启用，避免双声。
- 厂商命令/参数名只出现在 driver 内部；`packages/core` 不出现厂商名。

## LVE 实测待办

- 连接路径 `/app0` / `/app1`。
- 握手帧与 JSON schema。
- `SetModel / SetExpression / StartMotion / play_sound` 的真实字段。
- 是否存在 `ParamMouthOpenY` 等参数注入。
- Origin 校验与 Tauri WebView 直连。

详见 `docs/avatar-lve-protocol.md`。
