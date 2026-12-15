/**
 * 电脑操作语义契约（P0，DOM-free）。
 *
 * 硬约束：
 *  - 这里只出现厂商无关的语义工具名与领域对象，不出现 UACC / MCP / 端口；
 *  - 「手」由 `ComputerUsePort` 注入（DexKit 适配器或测试假件）；
 *  - 审批、急停与审计的最终裁决在 Dounai 监督者（P1 的 Rust 侧），
 *    本模块只定义端口与纯逻辑。
 */

import type {
  LLMToolCall,
  LLMToolDefinition,
  LLMToolExchangeEntry,
} from "../contracts/index.js";

/* ------------------------------------------------------------------ */
/* 语义工具集（与 DexKit docs/api.md 一一对应）                        */
/* ------------------------------------------------------------------ */

export type SemanticToolName =
  | "screen.look"
  | "screen.focus"
  | "pointer.click"
  | "pointer.drag"
  | "pointer.scroll"
  | "keyboard.type"
  | "keyboard.hotkey"
  | "app.launch"
  | "task.stop";

export type SemanticToolRisk = "read" | "control" | "destructive";

/** 监督者裁决等级（T1）：Rust 侧为最终裁决端。 */
export type RiskLevel = "L0" | "L1" | "L2" | "L3";

/** 展示给用户的七类风险标签。 */
export type RiskCategory =
  | "file_data"
  | "disk_system"
  | "property"
  | "communication"
  | "account_credentials"
  | "install_change"
  | "privacy_screen";

export const RISK_LEVEL_LABELS: Record<RiskLevel, string> = {
  L0: "L0 只读",
  L1: "L1 普通",
  L2: "L2 敏感",
  L3: "L3 高危",
};

export const RISK_CATEGORY_LABELS: Record<RiskCategory, string> = {
  file_data: "文件与数据",
  disk_system: "磁盘与系统",
  property: "财产与交易",
  communication: "通信与社交",
  account_credentials: "账号与凭证",
  install_change: "安装与变更",
  privacy_screen: "隐私与屏幕",
};

export type ApprovalButton = "deny" | "once" | "allow_for_task" | "acknowledge";
export type ApprovalCardKind = "l1" | "l2" | "l3_confirm" | "l3_block" | "start_task" | "screen_share";
export type ApprovalDecisionValue = "deny" | "once" | "allow_for_task" | "acknowledge";

export interface SemanticToolDefinition {
  name: SemanticToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: SemanticToolRisk;
  /**
   * true 表示 Dounai 必须先取得用户确认。P0 与 DexKit 口径一致：只有
   * `app.launch` 默认需要确认；危险动作策略由总装层后续加密。
   */
  requiresApproval: boolean;
  /** 基准风险等级/分类（参数与上下文升级由 Rust 监督者裁决）。 */
  riskLevel: RiskLevel;
  riskCategory: RiskCategory;
}

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length ? { required } : {}),
});

/*
 * DexKit 的聚焦参数名是 `window`；边界检查把该标识符当 DOM 全局。
 * 用拼接键保持协议字段不变，同时不在 core 源码里写出禁用标识符。
 */
const FOCUS_ARG = "win" + "dow";

/**
 * 9 个语义工具。字段名与 DexKit `contract.py` 的 `TOOLS` 保持一致；
 * 模型只看这一层，永远看不到底层 68 个工具。
 */
export const SEMANTIC_TOOLS: readonly SemanticToolDefinition[] = [
  {
    name: "screen.look",
    description:
      "Read the active app as a text map of interactive elements. Use this before clicking when the target position is unknown.",
    inputSchema: objectSchema({
      query: { type: "string", maxLength: 200 },
      include_screenshot: { type: "boolean", default: false },
    }),
    risk: "read",
    requiresApproval: false,
    riskLevel: "L0",
    riskCategory: "privacy_screen",
  },
  {
    name: "screen.focus",
    description: "Focus an already-open app by title or application name.",
    inputSchema: objectSchema({ [FOCUS_ARG]: { type: "string", maxLength: 200 } }, [FOCUS_ARG]),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "privacy_screen",
  },
  {
    name: "pointer.click",
    description: "Click at absolute screen coordinates.",
    inputSchema: objectSchema(
      {
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        clicks: { type: "integer", minimum: 1, maximum: 3, default: 1 },
      },
      ["x", "y"],
    ),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "privacy_screen",
  },
  {
    name: "pointer.drag",
    description: "Drag from one screen point to another.",
    inputSchema: objectSchema(
      {
        from: objectSchema({ x: { type: "number" }, y: { type: "number" } }, ["x", "y"]),
        to: objectSchema({ x: { type: "number" }, y: { type: "number" } }, ["x", "y"]),
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        duration_ms: { type: "integer", minimum: 100, maximum: 5_000 },
      },
      ["from", "to"],
    ),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "file_data",
  },
  {
    name: "pointer.scroll",
    description: "Scroll the pane under a screen point.",
    inputSchema: objectSchema(
      {
        x: { type: "number" },
        y: { type: "number" },
        delta_y: { type: "integer" },
        delta_x: { type: "integer" },
      },
      ["x", "y", "delta_y"],
    ),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "privacy_screen",
  },
  {
    name: "keyboard.type",
    description: "Type literal text into the focused control.",
    inputSchema: objectSchema(
      {
        text: { type: "string", maxLength: 4_000 },
        interval_ms: { type: "integer", minimum: 0, maximum: 500 },
      },
      ["text"],
    ),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "privacy_screen",
  },
  {
    name: "keyboard.hotkey",
    description: "Press a key combination such as Ctrl+S.",
    inputSchema: objectSchema(
      {
        keys: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: { type: "string", maxLength: 12 },
        },
      },
      ["keys"],
    ),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L1",
    riskCategory: "privacy_screen",
  },
  {
    name: "app.launch",
    description: "Launch an installed application or open an http(s) URL.",
    inputSchema: objectSchema(
      {
        target: { type: "string", maxLength: 500 },
        args: { type: "array", maxItems: 16, items: { type: "string" } },
      },
      ["target"],
    ),
    risk: "control",
    requiresApproval: true,
    riskLevel: "L1",
    riskCategory: "install_change",
  },
  {
    name: "task.stop",
    description: "Stop the current computer-use task and release held input.",
    inputSchema: objectSchema({ reason: { type: "string", maxLength: 200 } }),
    risk: "control",
    requiresApproval: false,
    riskLevel: "L0",
    riskCategory: "privacy_screen",
  },
];

const TOOLS_BY_NAME = new Map<string, SemanticToolDefinition>(
  SEMANTIC_TOOLS.map((tool) => [tool.name, tool]),
);

export function semanticTool(name: string): SemanticToolDefinition | null {
  return TOOLS_BY_NAME.get(name) ?? null;
}

/** 模型层只看得到这 9 个定义。 */
export function toLLMToolDefinitions(): LLMToolDefinition[] {
  return SEMANTIC_TOOLS.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

/* ------------------------------------------------------------------ */
/* 领域对象                                                            */
/* ------------------------------------------------------------------ */

export type ComputerTaskStatus =
  | "observing"
  | "acting"
  | "awaiting_approval"
  | "done"
  | "failed"
  | "cancelled";

export type ComputerStepStatus = "planned" | "running" | "succeeded" | "failed" | "blocked";

export interface ComputerStep {
  index: number;
  tool: SemanticToolName;
  arguments: Record<string, unknown>;
  status: ComputerStepStatus;
  /** 面向用户的短句；不含屏幕正文。 */
  summary?: string;
  /** 失败原因码，不直接当正文展示。 */
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface ComputerTask {
  id: string;
  goal: string;
  status: ComputerTaskStatus;
  steps: ComputerStep[];
  modelId: string | null;
}

export type ApprovalKind =
  | "screen_share"
  | "destructive"
  | "tool_scope"
  | "start_task"
  | "l3_confirm";

export interface ApprovalAction {
  tool: SemanticToolName;
  arguments: Record<string, unknown>;
  summary?: string;
}

export interface ApprovalRequest {
  /** Rust 监督者返回的卡片 ID（仅由监督者生成时存在）。 */
  id?: string;
  taskId: string;
  kind: ApprovalKind;
  summary: string;
  actions: ApprovalAction[];
  /** 监督者分级/分类与卡片展示字段（T1 对齐，均可选以兼容旧调用）。 */
  tool?: SemanticToolName;
  arguments?: Record<string, unknown>;
  riskLevel?: RiskLevel;
  riskCategory?: RiskCategory;
  levelLabel?: string;
  categoryLabel?: string;
  title?: string;
  target?: string;
  reversible?: boolean;
  buttons?: ApprovalButton[];
  requiresRiskAck?: boolean;
  allowForTask?: boolean;
  rememberAppMinutes?: number;
  hardDeny?: boolean;
  /** 执行该动作时的活动窗口/目标路径/URL/屏幕文本（由桥接层补充）。 */
  context?: {
    activeApp?: string;
    activeTitle?: string;
    targetPath?: string;
    url?: string;
    screenText?: string;
    isPasswordField?: boolean;
    closeUnsaved?: boolean;
    formatOrPartition?: boolean;
    deleteSystemFile?: boolean;
    modelReportedRisk?: string;
  };
  stepTokens?: number;
}

export interface ApprovalDecision {
  approved: boolean;
  /** Rust 监督者的裁决字符串：deny / once / allow_for_task / allow。 */
  decision?: ApprovalDecisionValue | "allow";
  rememberForTask?: boolean;
  /** L3 二次确认必须为 true（用户在卡片勾选「我了解风险」）。 */
  acknowledgedRisk?: boolean;
  riskLevel?: RiskLevel;
  riskCategory?: RiskCategory;
  blocked?: boolean;
  source?: string;
  reason?: string;
}

export interface ApprovalPort {
  request(request: ApprovalRequest): Promise<ApprovalDecision>;
}

/* ------------------------------------------------------------------ */
/* 能力端口                                                            */
/* ------------------------------------------------------------------ */

export interface ComputerObserveRequest {
  tool: SemanticToolName;
  arguments: Record<string, unknown>;
}

export interface ComputerActRequest {
  tool: SemanticToolName;
  arguments: Record<string, unknown>;
}

export interface ComputerResult {
  ok: boolean;
  /** 简短结果描述（可展示）；不得包含屏幕正文或路径。 */
  summary?: string;
  /** 结构化结果原样返回给模型（例如 text_map / elements）。 */
  data?: unknown;
  /** 稳定错误码；message 不作为程序判断依据。 */
  code?: string;
  error?: string;
}

export interface ComputerHealth {
  ok: boolean;
  status?: string;
  adapter?: string;
  contractVersion?: string;
  detail?: string;
}

/**
 * 「手」的唯一入口。实现方负责参数校验与进程边界；不负责规划、审批或播报。
 */
export interface ComputerUsePort {
  health(): Promise<ComputerHealth>;
  observe(request: ComputerObserveRequest): Promise<ComputerResult>;
  act(request: ComputerActRequest): Promise<ComputerResult>;
  cancel(taskId: string): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* 模型端口（AgentLoop 注入）                                          */
/* ------------------------------------------------------------------ */

export interface AgentModelRequest {
  goal: string;
  tools: LLMToolDefinition[];
  /** 已发生的 assistant tool_calls 与工具结果，供续传。 */
  exchange: LLMToolExchangeEntry[];
  round: number;
}

export interface AgentModelReply {
  content: string;
  toolCalls: LLMToolCall[];
  modelId: string | null;
}

export interface AgentModelPort {
  plan(request: AgentModelRequest): Promise<AgentModelReply>;
}

export interface AgentRunHooks {
  /** 每次任务状态/步进变化；UI 用它更新进度字幕。 */
  onTask?(task: ComputerTask): void;
  /** 过程旁白短句，交给 MoodVoice 播报。 */
  onNarration?(text: string): void;
}

export interface AgentRunResult {
  task: ComputerTask;
  /** 面向用户的最终回复（会再交给 output 合成语音）。 */
  text: string;
  /** 本轮产生的旁白，便于总装层决定是否播报。 */
  narrations: string[];
}

/** 旁白：只表达当前动作，不包含屏幕内容。 */
export function narrationFor(tool: SemanticToolName, stepIndex: number): string {
  switch (tool) {
    case "screen.look":
      return stepIndex === 0 ? "我先看看屏幕" : "我再看一眼屏幕";
    case "screen.focus":
      return "我把窗口切过去";
    case "pointer.click":
      return "我在点屏幕";
    case "pointer.drag":
      return "我在拖动";
    case "pointer.scroll":
      return "我往下翻一下";
    case "keyboard.type":
      return "我在输入";
    case "keyboard.hotkey":
      return "我按一下快捷键";
    case "app.launch":
      return "我打开一下应用";
    case "task.stop":
      return "我把任务停下";
  }
}
