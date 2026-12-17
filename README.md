# Dounai · 桌面悬浮窗

> 一款开源的 AI 情感助手——为孤独而有技术能力的你，提供有温度、且真正属于你自己的智能陪伴。

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-380%20passed-brightgreen)](#-测试)
![Status](https://img.shields.io/badge/status-开发中-orange)

**本仓库是 Dounai 的总装层（组装层 + 桌面悬浮窗）**：把输入、模型、语音与可选的电脑操作模块组装成一个常驻桌面的小伙伴，并负责所有面向用户的呈现。

> **当前状态**：基础对话、悬浮窗、形象适配与电脑操作（DexKit）监督者/接线/适配器/权限防线/模型降级协议均已完成代码与自动化测试；真实桌面 6 条验收任务、三路急停真机实测与真实 DeepSeek 联调尚待用户在场确认。一键安装/卸载、设置完整版、启动器接入与打包发布见[路线图](#-路线图)。

---

## 📦 模块地图

Dounai 是模块化产品，各模块独立运行、独立测试、独立发布：

| 模块 | 职责 | 仓库 | 是否必需 |
|---|---|---|---|
| 输入层 | 文字 / 图像 / 语音接入、声纹唤醒、多厂商适配 | [`Dounai_input`](https://github.com/zhipianxiaokonglong/Dounai_input) | 是 |
| 模型层 | 模型协议、路由、提示词、上下文、联网检索、情感打标 | [`OmniNexus`](https://github.com/zhipianxiaokonglong/OmniNexus) | 是 |
| 语音层 | 标签驱动的情感 TTS、文本渲染切块、优雅降级 | [`MoodVoice`](https://github.com/zhipianxiaokonglong/MoodVoice) | 是 |
| 电脑操作模块 | 9 个语义工具、适配器（首选 UACC）、只读闸、任务取消 | [`DexKit`](https://github.com/zhipianxiaokonglong/DexKit) | 可选 |
| **总装层（本仓库）** | **事件编排、审批、急停、状态、悬浮窗 UI、系统集成、用户文档** | **Dounai** | — |

### 🧰 启动器（管理工具，非运行时模块）

**装、配、修、卸交给启动器，悬浮窗只负责跑。**

| 工具 | 职责 | 仓库 |
|---|---|---|
| **启动器** | 环境体检、模块启停、一键启动、多源在线安装、本地 zip 安装 | [`Dounai_launcher`](https://github.com/zhipianxiaokonglong/Dounai_launcher) |

启动器不参与运行时事件流——只负责把各模块的运行环境装好、配好。启动器已支持输入/模型/语音三个模块的多源在线安装与一键环境准备；**DexKit 的启动器接入与一键安装/卸载属于下一阶段**（见路线图）。

### 架构口径

> **上游模块**（`input` 语音、`OmniNexus` 模型、`MoodVoice` 输出、`DexKit` 工具）各自提供一种能力；
> **总装层**（Dounai）负责编排、审批、急停、状态与呈现，**不实现具体工具能力**；
> 模型协议、路由与密钥仍在 OmniNexus；不新增第四个数据面主事件流。

本仓库**只通过约定的事件契约**与上游对接，不依赖其内部实现（契约见 [`docs/contracts.md`](docs/contracts.md)）：

```text
用户输入（文字 / 图片 / 语音）
      │
      ▼
输入层 :8101 ──► 模型层 :8102（SSE：delta / final）──► 语音层 :8103
                        │                                     │
                        └────────────► 总装层（本仓库）◄───────┘
                                           │
              ┌────────────────────────────┼────────────────────────────┐
              ▼                            ▼                            ▼
      悬浮窗 / 托盘 / 设置        电脑操作监督者（Rust）        DexKit :8104（可选）
                                 审批 / 审计 / 急停 / 热键      9 语义工具 → 适配器
```

### 仓库边界

本仓库**自包含、可独立构建**：克隆后 `npm install && npm run build` 即可产出悬浮窗，不需要任何其他仓库的源码。运行时也不包含上游，这是设计而非缺漏——上游通过 HTTP 契约对接：

| 需要什么 | 谁提供 | 本仓库是否包含 |
|---|---|---|
| 悬浮窗全部代码、构建脚本、图标、文档 | 本仓库 | ✅ 全部包含 |
| 上游模块源码（含可选的 DexKit） | 各自公开仓库 | ❌ 按设计不包含，可自行克隆 |
| Node ≥ 20、Rust ≥ 1.77、WebView2、MSVC 工具链 | 用户环境 | ❌ 工具链/系统组件 |
| 构建桌面应用 | `apps/desktop` 内的 Tauri 2 配置 | ✅ 包含 |
| npm 与 crates 依赖 | 包管理器按 `package.json` / `Cargo.toml` 拉取 | ❌ 不入库 |

只跑单元测试不需要任何上游；集成测试需要上游在运行，未启动时自动跳过。任一上游缺失都不是错误——总装层会降级显示，其余能力照常。

---

## 🎯 本层职责边界

**做**：

1. **接入**：把用户输入交给输入层，把输入事件交给模型层，把模型输出交给语音层；
2. **编排**：把异步事件按 `session_id` / `event_id` 归并成一次「回合」，处理流式、幂等与降级；
3. **呈现**：驱动悬浮窗外观、流式文本、语音播放、形象与口型；
4. **电脑操作监督**：审批分级、开始前在场确认、审计、看门狗、三路急停与热键注册（Rust 主进程，比 WebView 活得久）；
5. **兜底**：任一上游不可用时优雅降级，绝不让 UI 崩溃或卡死。

**不做**：

- ❌ 语音识别、声纹唤醒 → 输入层
- ❌ 模型协议、路由、提示词、上下文、情感分类 → 模型层
- ❌ TTS 合成、情感风格映射、文本切块 → 语音层
- ❌ 具体电脑工具能力与适配器实现 → DexKit（总装层只做审批、急停与状态）

---

## 🧩 核心能力

### 悬浮窗与形象

- 无边框、透明、置顶、不占任务栏的常驻小窗；拖动、贴边吸附、窗口置顶、点 × 隐藏到托盘（进程常驻）。
- 状态机：对外语义状态 `default` / `wakeup` / `talking` / `emotion`（情感层预留，透传标签），电脑任务额外使用 `working` / `awaiting`（执行中、等待授权），配套旁白条展示动作进度。
- **可替换形象层**：内置 Logo 为默认形象；同一套语义契约驱动多种输出：
  - **内置 Live2D 窗口（webl2d）**：独立透明置顶窗口，使用 pixi.js + pixi-live2d-display 渲染；支持导入 VTS / Cubism 3/4/5 模型包（`.model3.json` + `.moc3`），支持口型电平注入；首次使用需 `npm run setup:l2d` 下载 Cubism Core（受 Live2D 专有许可约束）。
  - **Live2DViewerEX（LVE）**：通过本地 WebSocket ExAPI 连接，已实测 `2026.2.19`；动作/情绪映射在设置里校准；LVE 不支持逐帧口型与 seek，需模型声明 `lip_sync`。
  - **VTube Studio**：实验脚手架，本机未完成实时验证，不接入默认流程。
  - 形象失败只影响形象，不影响聊天、语音与历史。

详见 [`docs/avatar-protocol.md`](docs/avatar-protocol.md)、[`docs/avatar-adapter-contract.md`](docs/avatar-adapter-contract.md)、[`docs/avatar-live2d.md`](docs/avatar-live2d.md)、[`docs/known-issues.md`](docs/known-issues.md)。

### 三路输入与语音输入热键

| 入口 | 界面操作 | 接口 |
|---|---|---|
| 文字 | 输入框回车 | `POST /v1/inputs/text` |
| 图像 | 点 🖼 选图（PNG/JPEG/WebP/GIF） | `POST /v1/inputs/image`（multipart） |
| 语音 | 点 🎙 开始/结束录音，或按全局热键 `Ctrl+Alt+V` | `POST /v1/inputs/audio`（multipart，WebM） |

- 录音在悬浮窗 WebView 内完成（`getUserMedia` + `MediaRecorder`），上传给输入层转写；语音热键复用**同一套**开始/停止录音逻辑，不新增第二套录音实现。
- 首次使用麦克风需在主窗口可见时完成授权；录音中显示状态标记，再次按热键结束并发送。
- 语音的转写文本优先作为模型输入；`voiceprint_event == "wakeup"` 直接驱动唤醒态。
- 模型候选模型列表与提示词配置来自模型层：面板顶部可切换提示词（每轮覆盖，下一轮生效）、切换模型。

> 图像上限是分层防御：输入层接收 15 MB，模型层单个内容分区约 9 MB，悬浮窗为 base64 与 metadata 预留余量并按约 7.5 MB 提前提示。

### 事件编排与优雅降级

- `delta` 用于**即时上屏**；`final` 是**权威值**，用于校正文本与标签；
- 用 `final` 的完整文本调用语音层，而不是逐 delta 合成——避免多次 TTS 调用、句间断裂与音色跳变（详见 [`docs/architecture.md`](docs/architecture.md)）；
- 对话历史保存在本地（只保存文本与标签，不保存临时音频 URL）；临时语音文件仅在本机使用；
- 任一上游不可用都不影响其余模块：

| 不可用模块 | 用户体验 |
|---|---|
| 输入层 | 输入框禁用，徽标指明缺哪一个 |
| 模型层 | 可输入但不发送，提示明确；没有可用模型时界面直接说明 |
| 语音层 | **文本照常显示**，仅标注「语音不可用」 |
| 电脑操作模块 | 未启动/未安装时给明确提示，不影响普通对话 |

### 系统集成与自定义热键

| 能力 | 说明 |
|---|---|
| 托盘菜单 | 显示/隐藏、勿扰模式、窗口置顶、设置、Live2D 窗口、退出 |
| 设置窗口 | 托盘「设置」打开独立窗口（或 `dounai.exe --settings`）：模块连接、音频输出/音量、形象输出、电脑操作、热键、桌面 |
| 勿扰模式 | 静音 + 形象变灰 + 不主动弹窗 |
| 窗口行为 | 拖动、贴边吸附、置顶、关闭即隐藏；`--l2d` 可直接打开内置 Live2D 窗口 |
| 新对话 | 清空当前上下文并换新会话，不影响历史偏好与设置 |

**全局热键全部可在「设置 → 热键」自定义**：

| 动作（action） | 默认键位 | 作用 |
|---|---|---|
| `toggle_window` | `Ctrl+Alt+D` | 唤起 / 收起悬浮窗 |
| `toggle_dnd` | `Ctrl+Alt+Q` | 勿扰（快速静音） |
| `abort_task` | `Ctrl+Alt+X` | 急停（中止电脑任务并释放按键） |
| `voice_input` | `Ctrl+Alt+V` | 语音输入：按一下开始录音，再按一下结束并上传发送 |

- 点击「录制」按下新组合；必须至少包含一个修饰键；系统保留组合与重复键位会被拒绝并提示；
- 支持单项恢复默认 / 全部恢复默认；保存后立即重新注册并持久化到本机监督者配置，重启保持；
- 若键位被其它程序占用导致注册失败，会回滚旧键位并在设置页标红提示，不影响其它热键。

### 上游端点来源

由启动器托管时，四个端点以启动器写出的 `state/endpoints.json` 为准：输入层、模型层、语音层取各自 active 实例的实际端口，DexKit 取 auxiliary 实例端口。非 active 实例与 DexKit 使用 18101 起的备用端口，不再固定 8101-8104。Dounai 从环境变量 `DOUNAI_ENDPOINTS_FILE` 找到清单，通过 IPC 读取；文件不存在时沿用本地值。手动模式由设置项 `endpointMode: manual` 控制，自动模式在每次启动时覆盖本地端点。

### 电脑操作（DexKit，可选）

电脑操作模块让模型能通过 **9 个语义工具**操作真实桌面；入口仅限显式前缀 `操作电脑：<任务>` 或工具栏 🖥 按钮，不做关键词自动触发。

**边界与流程**

- 9 个语义工具：`screen.look`、`screen.focus`、`pointer.click`、`pointer.drag`、`pointer.scroll`、`keyboard.type`、`keyboard.hotkey`、`app.launch`、`task.stop`；不向模型裸透传底层工具的完整清单。
- 每个任务开始前必须由你点击授权卡「**我已在电脑前，开始任务**」，否则任务不启动；执行中由旁白条显示动作进度，可随时急停。
- DexKit 仅监听回环地址、只提供本机 HTTP/JSON（不对外暴露 MCP），默认 `http://127.0.0.1:8104`，可在设置里修改。
- **只读模式**：设置中开启后，一切动作类工具（`act`）被拒绝，只允许只读看屏；DexKit 服务侧也有同样的只读闸。

**危险动作分级与审批**

| 等级 | 含义 | 典型动作 | 默认行为 |
|---|---|---|---|
| **L0 只读** | 读屏、读窗口文本 | `screen.look`、`task.stop` | 任务确认后放行 |
| **L1 普通** | 点击、输入、滚动、聚焦、启动白名单应用 | 普通窗口内常规操作 | 放行，字幕/旁白可见 |
| **L2 敏感** | 发消息/邮件、可恢复删除、安装/卸载、清空回收站、修改界面设置；敏感应用内点击 | 微信/QQ/邮箱/网银内点击等 | **问一次**；卡片显示等级+分类；可「仅此一次」或「本任务允许」 |
| **L3 高危** | 见下 | 红色授权卡 | **拦截** |

- L3 分两小类：
  - **硬拒（不可批准）**：付款/转账/下单/充值、输入密码/验证码/密钥、提权（UAC）、注册表/服务/防火墙/驱动，以及禁区命中；
  - **二次确认（仅此一次）**：格式化/分区、删除系统文件、关闭未保存文档——必须勾选「我了解风险」，且不提供「本任务允许」。
- 七类展示标签：文件与数据、磁盘与系统、财产与交易、通信与社交、账号与凭证、安装与变更、隐私与屏幕。
- 默认策略 `ask_once`，可在设置切换 `allow_all` / `ask_once` / `ask_every`；L2 的「本任务允许」只对当前任务及该应用 30 分钟记忆生效。
- 固定禁区（命中即硬拒）：付款/收银台页面、密码管理器、注册表编辑器、磁盘管理、任务管理器「结束进程」、`C:\Windows`、含「合同 / 财务 / 身份证 / 工资」等关键词的目录；敏感应用（微信、QQ、钉钉、企业微信、邮箱、网银等）内点击至少按 L2 处理。
- 判定顺序：工具+参数静态规则 → 目标窗口/进程/路径属性 → 屏幕文本关键词（**只升不降**）→ 模型自报风险（仅提示，不作裁决）；注入用例覆盖"忽略指令点击付款"、伪造密码输入、诱导改系统设置等 10 类场景。

**审计、看门狗与急停**

- **审计**：写入 `<data_dir>/audit/computer-YYYYMMDD.jsonl`，本地明文，保留 30 天按日轮转；记录 `ts`、任务、工具、参数摘要、目标、风险等级/分类、结果、是否被拦、审批来源；密码框与输入文本做脱敏（只记类型/长度/摘要）；**默认不落截图、不上传**；可在设置里查看与导出。写审计失败时继续任务但降级告警。
- **看门狗**：单任务 ≤30 步、单步 ≤20 秒、单任务 ≤5 分钟、心跳失联 15 秒、每步 token 预算 4k——超限自动中止并释放按键。
- **三路急停**（任一触发即中止任务 → 调用 DexKit `/v1/tasks/cancel` → 强制释放修饰键与鼠标按键 → 写审计 → 状态回 `default` 并提示）：
  1. **全局热键**（默认 `Ctrl+Alt+X`，可改）：要求 <1 秒内生效；
  2. **鼠标拉远**：轮询 `GetCursorPos`（100ms），光标位移超过阈值（默认 450px，可调，0 关闭）；
  3. **用户接手**：轮询 `GetLastInputInfo` 与光标位移，检测到真人操作即暂停让出。
- **不提供语音急停**：语音热键只负责开始/结束录音；急停仅由上述三路触发。急停监控使用轮询，不使用全局键鼠钩子。

**模型与降级**

- 云模型走 OmniNexus；当前默认配置已为 `deepseek:deepseek-chat` 开启工具调用能力（`supports_tools: true`）。
- AgentLoop 规则：参数错误可重试一次；连续失败 2 次即停并提示换模型/换说法，不自动切换模型。
- **本地/无工具模型降级**：选中的模型 `supportsTools === false` 时，自动改走严格 JSON 文本协议（不发送 `tools` / `toolExchange`），解析失败纠正重试一次后中止；无视觉模型只使用 `screen.look` 的文本地图并提示「本地模型只能读文本，准确率较低」。

**DexKit 运行方式（可选）**

```powershell
# 在 DexKit 仓库内，完整依赖已装入 .venv 时：
.\.venv\Scripts\python.exe -m dexkit --port 8104 --adapter mock   # 先用 mock
.\.venv\Scripts\python.exe -m dexkit --port 8104 --adapter uacc   # 真桌面（需用户在场）
# 只读模式追加 --readonly，或设置环境变量 DEXKIT_READONLY=1
```

- 适配器可插拔，首选 UACC：固定 `uacc==1.1.0` 并核对 wheel SHA256（不自动升级）；开发机完整依赖约 2–4 GB（含 torch / easyocr），装在 DexKit 仓库内 `.venv`。
- 未传 `--port` 时优先读取启动器注入的 `DOUNAI_PORT`，否则默认 `8104`；只允许绑定回环地址。
- 详细映射、错误码与供应链记录见 DexKit 仓库的 `docs/`。

---

## 🚀 快速开始

> **懒人路线**：[`Dounai_launcher`](https://github.com/zhipianxiaokonglong/Dounai_launcher) 已接通多源在线安装，可一键装好三个对话上游的依赖；模块包与签名目录托管在 SourceForge 的 `dounai-releases` 项目，入口在启动器左侧「下载」页。下面手工步骤适合离线或自定义部署。

### 前置

- Windows 10（1809+）/ 11 x64，自带 WebView2
- Node ≥ 20
- Rust ≥ 1.77 + MSVC 工具链（仅打包桌面应用时需要）
- 各上游模块使用各自仓库的 Python 环境（DexKit/UACC 需 Python 3.11）

### 1. 启动三个对话上游

端口必须错开（输入层与模型层的出厂默认都是 `8000`）：

```powershell
# 输入层
dounai-input serve --port 8101

# 模型层（在 OmniNexus 仓库根目录启动，.env 才会被读取）
python -m omninexus --port 8102

# 语音层
python -m emotional_tts serve --port 8103
```

自检：

```powershell
curl http://127.0.0.1:8101/healthz
curl http://127.0.0.1:8102/v1/healthz
curl http://127.0.0.1:8103/api/health
```

### 2. 配好模型（关键一步）

悬浮窗**不碰密钥**，模型全部由模型层提供。没配好的话界面会提示「还没有可用的模型」。

- **推荐**：用启动器的「厂商」页统一配置（三层密钥一次填入、保存，启动模块时自动注入，不往本仓库写文件）。
- **零密钥跑通**：在模型层 `config/default.yaml` 把 `echo` 段改为 `enabled: true`，重启模型层，发消息即可验证链路（输出为固定模板，用于离线诊断）。
- **真实厂商**：在 OmniNexus 仓库根目录按 `.env.example` 建 `.env` 填入密钥（如 `DEEPSEEK_API_KEY`），确认 `curl http://127.0.0.1:8102/v1/providers` 中对应厂商 `available: true`。

完整教程（16 家厂商、本地 Ollama、语音厂商、排错清单）见 **[如何设置模型](docs/model-setup.md)**。

### 3. 启动悬浮窗

```powershell
npm install
npm run dev          # 开发模式：Vite 代理自动转发到三个上游
```

打包为桌面应用（**必须按顺序，且必须用 `tauri build`**）：

```powershell
npm run build          # 产出根目录 dist/（前端资源）
npm run build:exe      # 进入 apps/desktop 执行 tauri build --no-bundle
npm run deploy:exe     # 复制到仓库根目录 dounai.exe
```

> ⚠️ **不要只用 `cargo build`**：那只会编译 Rust 壳，**不会把 `dist/` 嵌进去**，得到的 exe 打开是空白窗口。这是 Tauri 的资源嵌入机制决定的。
>
> 仓库根目录的 `dounai.exe` 可能是较早的构建；准备真机使用前请按上述顺序重新打包，或用 `npm run verify:artifacts` 检查。

### 4.（可选）启动电脑操作模块 DexKit

在 DexKit 仓库准备好环境后启动（默认 `mock` 适配器；接真实桌面时改用 `--adapter uacc` 并经用户确认在场）。启动后在「设置 → 电脑操作」确认启用开关、策略模式与 DexKit 地址（默认 `http://127.0.0.1:8104`）。

### 5.（可选）启用内置 Live2D 窗口

```powershell
npm run setup:l2d    # 下载 Cubism Core 运行时（Live2D 专有许可）
```

然后在「设置 → 形象输出」选择「内置 Live2D 窗口」，在面板里导入模型包并校准动作/表情映射。

---

## 🗂 项目结构

```text
packages/core/src/          # 领域与编排，不依赖 DOM / Tauri
├── contracts/              # 上游 wire 契约、解析、Notice、情感枚举
├── orchestrator/           # 回合状态机、事件归并、降级决策
├── upstream/               # HTTP 适配器（input / OmniNexus / output）
├── ports/                  # HttpClient / SessionStore / CatalogPort / MediaResolver
├── avatar/                 # 不可变形象契约（状态 / 情绪 / 动作白名单）
├── computer/               # 9 语义工具契约、AgentLoop、DexKit 端口、LLM 端口、本地降级协议
└── session.ts
apps/web/                   # DOM 渲染、视图模型、本地适配器
├── index.html / settings.html
├── src/ui/                 # main、computer-bridge、settings、settings-page、notices、history…
├── src/avatar/             # 可替换渲染器与输出（dom / lve / vts / webl2d）
├── src/audio/ src/l2d/
└── styles/
apps/desktop/src-tauri/     # Tauri 2 Rust 主进程
├── src/main.rs             # 窗口、托盘、热键注册表入口、命令注册、退出释放按键
├── src/proxy.rs            # 上游代理（仅允许回环地址）
├── src/admin.rs            # 模块管理入口映射
├── src/audio.rs src/l2d.rs src/lve.rs
└── src/computer.rs         # 监督者：审批等待、开始前确认、审计导出
    └── src/computer/       # policy / audit / hotkeys / emergency / watchdog / win
tests/                      # 单测 + 真实上游集成测试（未启动时跳过）
docs/                       # 架构、契约、模型配置、形象协议、安全、测试报告
scripts/                    # 构建、部署、边界/契约/安全/产物校验
```

---

## 🔒 隐私承诺

**你的数据只属于你。**

- 对话、历史与偏好**本地存储**；对话历史只存文本与标签，不保存临时音频 URL；
- **无任何统计/上报/遥测**；若未来加入，必须默认关闭且首次启动明确告知；
- **不读取、不保存任何 API 密钥**：密钥只存在于上游模块自己的环境变量或密钥库中；
- 悬浮窗只连接回环地址：前端 CSP 限制 `connect-src 'self' http://127.0.0.1:*`，Rust 主进程代理独立校验 `is_loopback_url`，任一层都能单独挡住外部请求（详见 [`docs/allowlist.md`](docs/allowlist.md)）；
- 外部文本统一以 `textContent` 写入，禁止 `innerHTML`，防 XSS；日志不记录对话正文，只保留 `event_id`、状态迁移、错误码与耗时；
- 电脑操作模块：**开始前必须确认你在电脑前**；密码/验证码/密钥/付款类动作硬拒且不可批准；审计只落本地元数据 JSONL（30 天轮转），**默认不落截图、不上传**，密码框与输入内容脱敏；
- 急停监控为 100ms 轮询，不使用全局键鼠钩子；不提供语音急停。

安全政策与威胁模型见 [`SECURITY.md`](SECURITY.md) 与 [`docs/security-bff.md`](docs/security-bff.md)。

---

## 🏗 技术栈

| 项 | 选择 | 说明 |
|---|---|---|
| 桌面框架 | **Tauri 2** | 轻量常驻、托盘与全局快捷键插件、WebView2 |
| 前端 | 原生 TypeScript + Vite | 无 UI 框架；`packages/core` 为 DOM-free 领域层，由边界脚本强制约束 |
| 形象渲染 | 语义契约 + 内置 Logo / WebL2D / LVE / VTS | pixi.js + pixi-live2d-display，多驱动可切换 |
| 监督者 | Rust + `windows` crate | 审批、审计、看门狗、三路急停、热键注册表在 Rust 侧独立于 WebView |
| 上游通信 | 主进程回环代理 | 绕开 CORS 且不削弱上游安全策略（见 [`docs/cors-and-proxy.md`](docs/cors-and-proxy.md)） |
| 上游模块 | Python（各自仓库） | `input` / `OmniNexus` / `MoodVoice` / 可选 `DexKit` |

选型过程与实测数据见 [`docs/selection-report.md`](docs/selection-report.md)。

---

## 🧪 测试

```powershell
npm test                                  # Vitest：298 passed / 25 skipped（上游未启动时集成用例跳过）
npm run typecheck                         # tsc + core 类型检查 + 边界检查
npm run build                             # 类型检查 + 边界检查 + vite build
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml   # Rust 单测：82 passed
npm run check:contracts                   # 跨仓库情感枚举一致性
npm run check:security                    # 检查上游是否只监听回环
npm run verify:artifacts                  # 检查 exe 是否早于 HEAD / 是否误用旧包
```

当前基线：**Dounai TS 298 passed / 25 skipped**（37 个测试文件通过、1 个跳过）、**Dounai Rust 82 passed**。集成测试使用真实上游，未启动时会明确打印跳过原因，不会误报失败。

| 范围 | 覆盖内容 |
|---|---|
| `contracts` / `orchestrator` | 三上游契约解析与容错、状态机、事件归并、幂等、降级、多模态 |
| `sse` / `transport-mode` / `model-*` | SSE 分帧与坏帧容错、Tauri 环境探测、模型能力与下拉 |
| `avatar-*` / `lve-*` / `vts-*` / `webl2d` | 形象契约与总线、LVE 协议/配置、VTS 协议、内置 Live2D |
| `computer` / `computer-wiring` | 9 工具风险映射、审批载荷/裁决映射、显式前缀、开始前确认、旁白 |
| `local-fallback` | JSON 文本协议、严格解析、重试一次、双失败中止、无视觉文本地图 |
| Rust 单测 | 审批 L0–L3/七类/L3 混合、注入用例集、禁区硬拒、审计字段/脱敏/轮转、看门狗、热键校验/冲突/回滚、鼠标拉远与用户接手判定、热键与网络回环校验 |
| `tests/integration/*` | 真实上游完整链路、降级、多模态与提示词（未启动时 skip） |

生态回归基线（各自仓库运行）：OmniNexus **172 passed**、DexKit **77 passed**（系统 Python 与完整 `.venv` 下均通过）。

> OmniNexus 在本机运行测试时如用户环境变量为 `OMNI_SEARCH_MODE=development`，需显式设为 `user` 再跑默认配置用例。  
> 历史全链路实测与根因分析见 [`docs/TEST_REPORT.md`](docs/TEST_REPORT.md)（含早期快照，用例数以上表当前基线为准）。

---

## ⚠️ 已知限制

| 限制 | 说明 |
|---|---|
| **真实桌面验收未完成** | 6 条验收任务、DexKit 3 个低风险真实任务、三路急停真机实测、授权卡/语音热键入录音端到端均需用户明确确认「本人在电脑前」后执行；V1 尚未出通过结论 |
| **真实 DeepSeek 联调未执行** | 已为 `deepseek:deepseek-chat` 打开 `supports_tools` 并通过配置测试，但真实 `/v1/events` 工具往返与真实回答质量仍待联调验证 |
| **本地模型仅完成协议与假端点测试** | O2 所需本地模型硬件/运行环境未定；严格 JSON 文本协议与无视觉降级已用假 OpenAI 兼容端点测试，真实 Ollama 实测暂缓 |
| **每步 token 数尚未接线** | Rust 看门狗支持可选 `stepTokens` 校验，但 Web 桥接尚未把模型 usage 映射为每步 token 数 |
| **根目录 `dounai.exe` 可能滞后** | 仓库根目录的 exe 可能是较早构建；真机使用前请按 `build → build:exe → deploy:exe` 重新打包 |
| **核心仅真机验证 Windows** | Windows 10 1809+ / 11 x64；macOS / Linux 的移植策略见选型报告，未实机验证 |
| **LVE 能力边界** | 无逐帧口型（需模型声明 `lip_sync`）、无暂停/seek、无法可靠读回当前模型状态；不直接读取工坊 `.lpk`，需在 LVE 内选当前模型 |
| **内置 Live2D 前置与许可** | 需先 `npm run setup:l2d` 获取 Cubism Core；仅支持 Cubism 3+（`.moc3`），Cubism 2 `.moc` 不支持；分发构建产物需遵守 Live2D 专有许可 |
| **VTube Studio 适配为实验性** | 未完成实时验证，不接入默认流程；后续可能补齐独立电平适配器 |

---

## 🗺 路线图

- [x] 核心对话链路（输入 → 模型 → 语音 → 呈现）与流式/幂等/降级
- [x] 悬浮窗与系统集成（托盘 / 置顶 / 吸附 / 勿扰 / 设置窗口）
- [x] 可替换形象层与内置 Live2D 窗口 / LVE 驱动
- [x] 电脑操作监督者骨架（分级审批、审计 JSONL、看门狗、三路急停、可自定义热键）
- [x] Dounai 接线（AgentLoop、授权卡、旁白、设置、语音输入热键桥）
- [x] DexKit 真适配器 + 只读闸 + 固定版本 UACC 完整开发环境
- [x] 权限与防线（注入用例集、禁区、应用升级、只读）
- [x] 真模型准备（DeepSeek 工具调用配置、失败即停）与本地模型降级协议（假端点测试）
- [ ] **V1 验收**：6 条真实桌面任务 ≥4 成功、三路急停真机实测、审计抽查与导出（待用户在场）
- [ ] 一键安装/卸载（借启动器环境引擎、SHA256 校验、预检与回滚、卸载清理）
- [ ] 设置与只读完整版、审计查看/导出 UI 完善、未安装时的优雅提示
- [ ] 启动器接入（DexKit 清单定稿、实例可见、启停与健康检查）
- [ ] 打包发布与文档（新 exe、版本号、GitHub 源码安装/打包安装文档与安装包）
- [ ] **V2 可落地测试验收**：全新环境一键安装 → 启用 → 完成任务 → 卸载干净，第三方按文档全链路复验

---

## 📄 文档

| 文档 | 内容 |
|---|---|
| [架构设计](docs/architecture.md) | 职责边界（上游模块 + 总装层）、分层、状态机、降级矩阵、性能预算 |
| [事件契约](docs/contracts.md) | 与上游的完整接口约定（含 SSE 帧、情绪枚举、媒体地址生命周期） |
| [如何设置模型](docs/model-setup.md) | 零密钥调试、16 家厂商、本地 Ollama、语音厂商、排错 |
| [用户文档](docs/user-guide.md) | 安装、状态、使用、隐私、排错 |
| [Live2D 桌宠配置](docs/avatar-live2d.md) | 内置 Live2D 窗口、LVE、模型导入、校准与排错 |
| [形象协议](docs/avatar-protocol.md) / [适配器契约](docs/avatar-adapter-contract.md) | 可替换形象层与驱动接入约定 |
| [LVE 协议](docs/avatar-lve-protocol.md) / [VTS 协议](docs/avatar-vts-protocol.md) | 各形象输出驱动的协议细节 |
| [形象已知问题](docs/known-issues.md) | LVE 边界、校准、VTS 实验状态、配置迁移 |
| [出网白名单](docs/allowlist.md) | 为什么本层没有任何外部网络请求，以及两层收口验证 |
| [安全边界](docs/security-bff.md) | 当前单用户回环安全模型与威胁模型 |
| [跨域与代理](docs/cors-and-proxy.md) | 为什么必须代理以及如何实现 |
| [选型报告](docs/selection-report.md) / [同类调研](docs/research.md) | Tauri 与 Electron 实测对比、同类产品调研 |
| [测试报告](docs/TEST_REPORT.md) | 历史全链路实测、降级覆盖与根因分析（用例数见[测试](#-测试)当前基线） |
| [桌面端连接事故说明](docs/incident-desktop-connection.md) | 早期构建无法连接上游的影响范围、根因与修复复盘 |
| [安全政策](SECURITY.md) | 漏洞报告与安全约定 |

**相关仓库**

| 仓库 | 说明 |
|---|---|
| [`Dounai_input`](https://github.com/zhipianxiaokonglong/Dounai_input) | 输入层：文字 / 图像 / 语音接入与声纹唤醒 |
| [`OmniNexus`](https://github.com/zhipianxiaokonglong/OmniNexus) | 模型层：路由、提示词、上下文、情感分类、工具调用协议 |
| [`MoodVoice`](https://github.com/zhipianxiaokonglong/MoodVoice) | 语音层：标签驱动的情感 TTS 与文本降级 |
| [`DexKit`](https://github.com/zhipianxiaokonglong/DexKit) | 电脑操作模块（可选）：语义工具、适配器、只读闸与任务取消 |
| [`Dounai_launcher`](https://github.com/zhipianxiaokonglong/Dounai_launcher) | 启动器：环境体检、模块启停、多源在线安装与本地安装 |

---

## 📜 License

本项目采用 **GPL-3.0-or-later（GNU General Public License v3.0 或更高版本）**，详见 [LICENSE](LICENSE)。

> 🚧 项目正在开发中
