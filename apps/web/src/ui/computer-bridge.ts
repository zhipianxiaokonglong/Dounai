/**
 * WebView ↔ Rust 监督者桥（T2）。
 *
 * - 审批：调用 T1 的 `computer_request_approval` / `computer_resolve_approval`；
 * - 任务：开始前确认、开始、心跳、单步完成、急停；
 * - 设置：策略三档、只读、DexKit 地址、鼠标拉远阈值、热键读写；
 * - 纯映射函数拆出便于单测（不依赖 Tauri / DOM）。
 */

import type {
  ApprovalDecision,
  ApprovalDecisionValue,
  ApprovalPort,
  ApprovalRequest,
  ComputerTask,
  RiskCategory,
  RiskLevel,
} from "@dounai/core";
import { isTauri, invokeApp, listenAppEvent } from "./bridge.js";

export interface BridgeApprovalPayload {
  taskId: string;
  tool: string;
  kind: string;
  arguments: Record<string, unknown>;
  summary: string;
  target?: string;
  context?: ApprovalRequest["context"];
  modelReportedRisk?: string;
  stepTokens?: number;
  preferWebview: boolean;
}

export interface BridgeApprovalDecisionRaw {
  id?: string | null;
  approved?: boolean;
  decision?: string;
  rememberForTask?: boolean;
  acknowledgedRisk?: boolean;
  reason?: string | null;
  riskLevel?: string | null;
  riskCategory?: string | null;
  blocked?: boolean;
  source?: string;
}

export interface BridgeApprovalCard {
  id: string;
  taskId: string;
  kind: "l1" | "l2" | "l3_confirm" | "l3_block" | "start_task" | "screen_share";
  tool: string;
  riskLevel: RiskLevel;
  riskCategory: RiskCategory;
  levelLabel: string;
  categoryLabel: string;
  title: string;
  summary: string;
  target: string;
  reversible: boolean;
  buttons: string[];
  requiresRiskAck: boolean;
  allowForTask: boolean;
  rememberAppMinutes: number;
  hardDeny: boolean;
}

export interface ComputerStatusData {
  enabled: boolean;
  mode: string;
  dexkitUrl: string;
  running: boolean;
  taskId?: string | null;
  readonly: boolean;
  auditWarning?: string | null;
  policyMode?: string;
}

export interface HotkeyItemData {
  action: string;
  label: string;
  accel: string;
  defaultAccel: string;
  error?: string | null;
}

export interface ComputerStartResult {
  taskId?: string | null;
  running: boolean;
}

/** 显式入口前缀（不做关键词自动识别）：`操作电脑：…`。 */
export function parseComputerCommand(text: string): string | null {
  const trimmed = text.trim();
  for (const prefix of ["操作电脑：", "操作电脑:"]) {
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return null;
}

/**
 * `AgentLoop` 的审批请求 → Rust `ApprovalRequestPayload`（camelCase）。
 * `activeTaskId` 是 Rust 侧 `computer_start_task` 返回的任务 ID；有值时优先使用。
 */
export function toBridgeApprovalPayload(
  req: ApprovalRequest,
  activeTaskId: string | null,
): BridgeApprovalPayload {
  const first = req.actions[0];
  const kind = req.kind === "start_task" ? "start_task" : req.kind === "screen_share" ? "screen_share" : "tool_scope";
  const tool =
    kind === "start_task"
      ? "task.start"
      : first?.tool ?? "screen.look";
  const context = req.context ? { ...req.context } : undefined;
  return {
    taskId: activeTaskId ?? req.taskId,
    tool,
    kind,
    arguments: req.arguments ?? first?.arguments ?? {},
    summary: req.summary,
    ...(req.target ? { target: req.target } : {}),
    ...(context ? { context } : {}),
    ...(req.context?.modelReportedRisk ? { modelReportedRisk: req.context.modelReportedRisk } : {}),
    ...(typeof req.stepTokens === "number" ? { stepTokens: req.stepTokens } : {}),
    preferWebview: true,
  };
}

export function mapBridgeDecision(raw: BridgeApprovalDecisionRaw): ApprovalDecision {
  const decision = raw.decision as ApprovalDecision["decision"] | undefined;
  const riskLevel = raw.riskLevel as RiskLevel | null | undefined;
  const riskCategory = raw.riskCategory as RiskCategory | null | undefined;
  return {
    approved: Boolean(raw.approved),
    ...(decision ? { decision } : {}),
    rememberForTask: Boolean(raw.rememberForTask),
    acknowledgedRisk: Boolean(raw.acknowledgedRisk),
    ...(riskLevel ? { riskLevel } : {}),
    ...(riskCategory ? { riskCategory } : {}),
    blocked: Boolean(raw.blocked),
    ...(typeof raw.source === "string" ? { source: raw.source } : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

export function mapDecisionToRust(
  decision: ApprovalDecision,
): {
  approved: boolean;
  decision: ApprovalDecisionValue | "allow";
  rememberForTask: boolean;
  acknowledgedRisk: boolean;
  reason?: string;
} {
  const value: ApprovalDecisionValue | "allow" =
    decision.decision ??
    (decision.approved
      ? decision.rememberForTask
        ? "allow_for_task"
        : "once"
      : "deny");
  return {
    approved: decision.approved,
    decision: value,
    rememberForTask: Boolean(decision.rememberForTask),
    acknowledgedRisk: Boolean(decision.acknowledgedRisk),
    ...(decision.reason ? { reason: decision.reason } : {}),
  };
}

export class ComputerBridge implements ApprovalPort {
  private activeTaskId: string | null = null;
  private readonly invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

  constructor(
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> = invokeApp,
    private readonly available: boolean = isTauri(),
  ) {
    this.invoke = invoke;
  }

  isAvailable(): boolean {
    return this.available;
  }

  /** `ApprovalPort` 合同入口：与 `requestApproval` 同一实现。 */
  request(req: ApprovalRequest): Promise<ApprovalDecision> {
    return this.requestApproval(req);
  }

  setActiveTaskId(id: string | null): void {
    this.activeTaskId = id;
  }

  activeTask(): string | null {
    return this.activeTaskId;
  }

  async requestApproval(req: ApprovalRequest): Promise<ApprovalDecision> {
    if (!this.available) {
      return { approved: false, decision: "deny", reason: "tauri_unavailable" };
    }
    try {
      const raw = await this.invoke<BridgeApprovalDecisionRaw>("computer_request_approval", {
        request: toBridgeApprovalPayload(req, this.activeTaskId),
      });
      return mapBridgeDecision(raw ?? {});
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { approved: false, decision: "deny", reason: message };
    }
  }

  /** 开始前确认卡：「我已在电脑前，开始任务」。 */
  async requestPresenceConfirmation(summary = "我已在电脑前，开始任务"): Promise<ApprovalDecision> {
    return this.requestApproval({
      taskId: this.activeTaskId ?? "pending",
      kind: "start_task",
      summary,
      actions: [],
    });
  }

  async startTask(goal: string): Promise<ComputerStartResult> {
    if (!this.available) throw new Error("当前环境没有 Tauri 桥");
    const status = await this.invoke<ComputerStatusData>("computer_start_task", {
      goal,
      confirmed: true,
    });
    if (status.taskId) this.activeTaskId = status.taskId;
    return { taskId: status.taskId ?? null, running: Boolean(status.running) };
  }

  /** Tell the supervisor an automation tool call is in flight (pause watchers). */
  async automationBegin(): Promise<void> {
    if (!this.available) return;
    try {
      await this.invoke("computer_automation_begin");
    } catch {
      // Supervisor state must not block the tool call itself.
    }
  }

  async automationEnd(): Promise<void> {
    if (!this.available) return;
    try {
      await this.invoke("computer_automation_end");
    } catch {
      // ignore
    }
  }

  async heartbeat(taskId = this.activeTaskId): Promise<void> {
    if (!taskId || !this.available) return;
    try {
      await this.invoke("computer_heartbeat", { taskId });
    } catch {
      // 心跳失败由看门狗兜底，不打断 UI。
    }
  }

  async stepDone(taskId = this.activeTaskId): Promise<void> {
    if (!taskId || !this.available) return;
    try {
      await this.invoke("computer_step_done", { taskId });
    } catch {
      // ignore
    }
  }

  async abort(reason = "user"): Promise<void> {
    if (!this.available) return;
    try {
      await this.invoke("computer_abort", { reason });
    } finally {
      this.activeTaskId = null;
    }
  }

  async stopTask(): Promise<void> {
    if (!this.available) return;
    try {
      await this.invoke("computer_stop_task");
    } finally {
      this.activeTaskId = null;
    }
  }

  async resolveApproval(id: string, decision: ApprovalDecision): Promise<void> {
    if (!this.available) return;
    await this.invoke("computer_resolve_approval", {
      id,
      decision: mapDecisionToRust(decision),
    });
  }

  async status(): Promise<ComputerStatusData | null> {
    if (!this.available) return null;
    try {
      return await this.invoke<ComputerStatusData>("computer_status");
    } catch {
      return null;
    }
  }

  async setMode(mode: string): Promise<void> {
    if (!this.available) return;
    await this.invoke("computer_set_mode", { mode });
  }

  async setReadonly(enabled: boolean): Promise<void> {
    if (!this.available) return;
    await this.invoke("computer_set_readonly", { enabled });
  }

  async setDexkitUrl(url: string): Promise<void> {
    if (!this.available) return;
    await this.invoke("computer_set_dexkit_url", { url });
  }

  async setCursorThreshold(px: number): Promise<void> {
    if (!this.available) return;
    await this.invoke("computer_set_cursor_threshold", { px });
  }

  async exportAudit(destination: string): Promise<number> {
    if (!this.available) throw new Error("当前环境没有 Tauri 桥");
    return this.invoke<number>("computer_audit_export", { destination });
  }

  async listHotkeys(): Promise<HotkeyItemData[]> {
    if (!this.available) return [];
    try {
      return await this.invoke<HotkeyItemData[]>("hotkey_list");
    } catch {
      return [];
    }
  }

  async setHotkey(action: string, accel: string): Promise<HotkeyItemData[]> {
    return this.invoke<HotkeyItemData[]>("hotkey_set", { action, accel });
  }

  async resetHotkey(action?: string): Promise<HotkeyItemData[]> {
    return this.invoke<HotkeyItemData[]>("hotkey_reset", { action: action ?? null });
  }

  onApprovalRequest(handler: (card: BridgeApprovalCard) => void): () => void {
    return listenAppEvent("dounai://computer-approval-request", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const card = payload as BridgeApprovalCard;
      if (typeof card.id === "string") handler(card);
    });
  }

  onAborted(handler: (info: { reason?: string; message?: string }) => void): () => void {
    return listenAppEvent("dounai://computer-aborted", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const info = payload as { reason?: string; message?: string };
      handler(info);
    });
  }

  onVoiceInputToggle(handler: () => void): () => void {
    return listenAppEvent("voice-input-toggle", () => handler());
  }

  /** 任务正常结束后通知监督者收尾（停看门狗/写 task.end 审计）并清空本地任务映射。 */
  async finishTask(): Promise<void> {
    if (this.available && this.activeTaskId) {
      try {
        await this.invoke("computer_stop_task");
      } catch {
        // Best effort: Rust watchdog abort remains the fallback.
      }
    }
    this.activeTaskId = null;
  }
}

/** 把任务步骤变化转成监督者心跳/单步完成通知（T2 的 onTask 钩子使用）。 */
export function notifyTaskProgress(
  bridge: ComputerBridge,
  task: ComputerTask,
  onChanged?: () => void,
): void {
  onChanged?.();
  if (!bridge.activeTask()) return;
  void bridge.heartbeat();
  const last = task.steps[task.steps.length - 1];
  if (
    last &&
    (last.status === "succeeded" || last.status === "failed" || last.status === "blocked")
  ) {
    void bridge.stepDone();
  }
}
