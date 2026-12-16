/**
 * `AgentLoop`：总装层的纯逻辑工具循环。
 *
 * 职责边界：
 *  - 只有这里决定「何时观察、何时动手、何时问用户、何时停」；
 *  - 模型端口、工具端口、审批端口全部注入，P0 用假件即可跑通；
 *  - 不碰 DOM、不读屏幕、不发网络请求。
 */

import type { LLMToolCall, LLMToolExchangeEntry } from "../contracts/index.js";
import {
  narrationFor,
  semanticTool,
  toLLMToolDefinitions,
  type AgentModelPort,
  type AgentRunHooks,
  type AgentRunResult,
  type ApprovalDecision,
  type ApprovalPort,
  type ApprovalRequest,
  type ComputerResult,
  type ComputerStep,
  type ComputerTask,
  type ComputerUsePort,
  type SemanticToolName,
} from "./contract.js";

export interface AgentLoopDeps {
  model: AgentModelPort;
  computer: ComputerUsePort;
  approvals: ApprovalPort;
}

export interface AgentLoopOptions {
  /** 单任务最多几次模型往返；到限即停，避免死循环。 */
  maxSteps?: number;
  /** 每个电脑任务开始前必须让用户点击「我在电脑前，开始任务」。 */
  requirePresenceConfirmation?: boolean;
  /** 连续失败上限（默认 2）；达到即停并提示换模型/换说法，不自动切换模型。 */
  maxConsecutiveFailures?: number;
  /**
   * 读屏并可能把屏幕内容交给云模型前，是否先要一次「屏幕分享」同意。
   * P0 使用 mock/假适配器，默认关闭；P1 真实读屏时必须打开。
   */
  requireScreenShareApproval?: boolean;
  now?: () => number;
}

type ArgsParse =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

function parseArguments(raw: string): ArgsParse {
  const text = raw.trim();
  if (!text) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, error: "invalid_arguments_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "arguments_not_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function createTaskId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneTask(task: ComputerTask): ComputerTask {
  return { ...task, steps: task.steps.map((step) => ({ ...step })) };
}

/** Tool results go back to a text-only tool loop; never inline a PNG data URL. */
function compactResultForModel(result: ComputerResult): ComputerResult {
  if (typeof result.data !== "object" || result.data === null || Array.isArray(result.data)) {
    return result;
  }
  const data = result.data as Record<string, unknown>;
  if (!("screenshot" in data)) return result;
  return {
    ...result,
    data: {
      ...data,
      screenshot: {
        omitted: true,
        note: "screenshot is not attached in the text tool loop; use the text_map",
      },
    },
  };
}

function approvalSummary(tool: SemanticToolName, args: Record<string, unknown>): string {
  if (tool === "app.launch" && typeof args.target === "string") {
    return `允许我打开「${args.target}」吗？`;
  }
  return `允许我执行「${tool}」这一步吗？`;
}

export class AgentLoop {
  private cancelled = false;
  private activeTask: ComputerTask | null = null;
  private readonly now: () => number;
  /** Latest observed screen/foreground context sent with policy requests. */
  private screenContext: NonNullable<ApprovalRequest["context"]> = {};

  constructor(
    private readonly deps: AgentLoopDeps,
    private readonly options: AgentLoopOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  /** 主动停止（急停/用户说“停”）。幂等，可重入。 */
  async cancel(reason = "user_request"): Promise<void> {
    this.cancelled = true;
    const task = this.activeTask;
    if (!task) return;
    task.status = "cancelled";
    try {
      await this.deps.computer.cancel(task.id);
    } catch {
      // 急停优先：工具端口失败不能阻止本地状态收敛。
    }
  }

  async run(goal: string, hooks: AgentRunHooks = {}): Promise<AgentRunResult> {
    const maxSteps = Math.max(1, this.options.maxSteps ?? 8);
    const maxFailures = Math.max(1, this.options.maxConsecutiveFailures ?? 2);
    const failureState = { count: 0 };
    const narrations: string[] = [];
    const say = (text: string): void => {
      narrations.push(text);
      hooks.onNarration?.(text);
    };
    const emit = (task: ComputerTask): void => {
      if (
        task.status === "done" ||
        task.status === "failed" ||
        task.status === "cancelled"
      ) {
        if (this.activeTask === task) this.activeTask = null;
      }
      hooks.onTask?.(cloneTask(task));
    };

    this.cancelled = false;
    this.screenContext = {};
    const task: ComputerTask = {
      id: createTaskId(),
      goal: goal.trim(),
      status: "observing",
      steps: [],
      modelId: null,
    };
    this.activeTask = task;
    emit(task);

    if (this.cancelled) {
      return this.finishCancelled(task, emit, narrations);
    }

    if (this.options.requirePresenceConfirmation) {
      task.status = "awaiting_approval";
      emit(task);
      say("开始前需要你确认在电脑前");
      let decision: ApprovalDecision;
      try {
        decision = await this.deps.approvals.request({
          taskId: task.id,
          kind: "start_task",
          summary: "我已在电脑前，开始任务",
          actions: [],
        });
      } catch {
        decision = { approved: false, reason: "approval_unavailable" };
      }
      if (!decision.approved) {
        return this.finishCancelled(task, emit, narrations, "好的，那先不开始。");
      }
      task.status = "observing";
      emit(task);
    }

    if (this.options.requireScreenShareApproval) {
      task.status = "awaiting_approval";
      emit(task);
      say("看屏幕前需要你点允许");
      const decision = await this.deps.approvals.request({
        taskId: task.id,
        kind: "screen_share",
        summary: "豆奶需要看当前屏幕来帮你完成操作，允许吗？",
        actions: [{ tool: "screen.look", arguments: {} }],
      });
      if (!decision.approved) {
        return this.finishCancelled(task, emit, narrations, "好的，那我先不看屏幕。");
      }
      task.status = "observing";
      emit(task);
    }

    say("我先看看屏幕");

    const exchange: LLMToolExchangeEntry[] = [];
    const tools = toLLMToolDefinitions();

    for (let round = 0; round < maxSteps; round += 1) {
      if (this.cancelled) return this.finishCancelled(task, emit, narrations);

      let reply;
      try {
        reply = await this.deps.model.plan({
          goal: task.goal,
          tools,
          exchange: [...exchange],
          round,
        });
      } catch {
        task.status = "failed";
        emit(task);
        return {
          task,
          text: "模型这边暂时没接上，我先停下了。",
          narrations,
        };
      }
      if (this.cancelled) return this.finishCancelled(task, emit, narrations);

      if (reply.modelId) task.modelId = reply.modelId;
      const calls = reply.toolCalls ?? [];
      if (calls.length === 0) {
        task.status = "done";
        emit(task);
        const text = reply.content.trim() || "好了，已经按你说的完成了。";
        return { task, text, narrations };
      }

      exchange.push({
        role: "assistant",
        content: reply.content,
        tool_calls: calls,
      });

      for (const call of calls) {
        if (this.cancelled) return this.finishCancelled(task, emit, narrations);
        const outcome = await this.runCall(
          task,
          call,
          exchange,
          emit,
          say,
          failureState,
          maxFailures,
        );
        if (outcome) return { task, text: outcome, narrations };
      }
    }

    task.status = "failed";
    emit(task);
    return {
      task,
      text: "我试了几步还是没完成，先停下了。你可以再说一次，或换个说法让我重试。",
      narrations,
    };
  }

  /** 执行一次工具调用；返回非空字符串表示任务应就此结束。 */
  private async runCall(
    task: ComputerTask,
    call: LLMToolCall,
    exchange: LLMToolExchangeEntry[],
    emit: (task: ComputerTask) => void,
    say: (text: string) => void,
    failureState: { count: number },
    maxFailures: number,
  ): Promise<string | null> {
    const tool = semanticTool(call.name);
    if (!tool) {
      // 模型越界：不猜、不执行，直接收敛。
      task.status = "failed";
      emit(task);
      exchange.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: "unknown_tool" }),
      });
      return "我拿到的动作不在允许范围内，已经停下了。";
    }

    const parsed = parseArguments(call.arguments);
    const args = parsed.ok ? parsed.value : {};
    const step: ComputerStep = {
      index: task.steps.length,
      tool: tool.name,
      arguments: args,
      status: "planned",
      startedAt: this.now(),
    };
    task.steps.push(step);
    emit(task);

    if (!parsed.ok) {
      step.status = "failed";
      step.error = parsed.error;
      step.finishedAt = this.now();
      task.status = "acting";
      emit(task);
      exchange.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: parsed.error }),
      });
      failureState.count += 1;
      if (failureState.count >= maxFailures) {
        task.status = "failed";
        emit(task);
        return "连续两次没成功，我先停下了。可以换个模型或换种说法再试。";
      }
      return null;
    }

    // Every step goes through the approval port so the supervisor can
    // classify it, enforce hard-deny rules, ask on L2/L3, and write audit.
    // L0/L1 steps are normally returned as allowed without showing a card.
    task.status = "awaiting_approval";
    emit(task);
    if (tool.requiresApproval) say("这一步需要你点允许");
    let decision: ApprovalDecision;
    try {
      decision = await this.deps.approvals.request({
        taskId: task.id,
        kind: tool.risk === "destructive" ? "destructive" : "tool_scope",
        summary: approvalSummary(tool.name, args),
        actions: [{ tool: tool.name, arguments: args }],
        tool: tool.name,
        arguments: args,
        ...(Object.keys(this.screenContext).length > 0
          ? { context: { ...this.screenContext } }
          : {}),
      });
    } catch {
      decision = { approved: false, reason: "approval_unavailable" };
    }
    if (!decision.approved) {
      step.status = "blocked";
      step.error = decision.reason ?? "denied_by_user";
      step.finishedAt = this.now();
      task.status = "cancelled";
      emit(task);
      exchange.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: step.error }),
      });
      return "这一步需要你同意才能继续，我先停下了。";
    }

    task.status = "acting";
    step.status = "running";
    emit(task);
    say(narrationFor(tool.name, step.index));

    let result;
    try {
      result =
        tool.risk === "read"
          ? await this.deps.computer.observe({ tool: tool.name, arguments: args })
          : await this.deps.computer.act({ tool: tool.name, arguments: args });
    } catch {
      result = { ok: false, code: "adapter_error", error: "computer port failed" };
    }
    if (this.cancelled) return null;

    if (result.ok && tool.name === "screen.look") {
      this.recordObservation(result.data);
    }

    step.status = result.ok ? "succeeded" : "failed";
    step.summary = result.summary ?? (result.ok ? "ok" : result.code ?? "failed");
    if (!result.ok) step.error = result.code ?? result.error ?? "failed";
    step.finishedAt = this.now();
    task.status = "acting";
    emit(task);

    exchange.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.name,
      content: JSON.stringify(compactResultForModel(result)),
    });

    if (tool.name === "task.stop") {
      task.status = "cancelled";
      emit(task);
      return "好，我停下了。";
    }
    if (result.ok) {
      failureState.count = 0;
    } else {
      failureState.count += 1;
      if (failureState.count >= maxFailures) {
        task.status = "failed";
        emit(task);
        return "连续两次没成功，我先停下了。可以换个模型或换种说法再试。";
      }
    }
    return null;
  }

  /** Remember active-window / screen text from screen.look for policy checks. */
  private recordObservation(data: unknown): void {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    const active = record.active_window;
    let app = "";
    let title = "";
    if (typeof active === "object" && active !== null) {
      const info = active as Record<string, unknown>;
      if (typeof info.app === "string") app = info.app.trim();
      if (typeof info.title === "string") title = info.title.trim();
    }
    // The Dounai panel itself is focused right after the user clicks an
    // approval card. Its own UI text (e.g. the "发送" button) must not be
    // treated as target-app screen content or overwrite the real context.
    if (title === "Dounai" || app.toLowerCase() === "dounai") return;
    const next: NonNullable<ApprovalRequest["context"]> = { ...this.screenContext };
    if (typeof record.text_map === "string") {
      next.screenText = record.text_map.slice(0, 16_000);
    }
    if (app) next.activeApp = app;
    if (title) next.activeTitle = title;
    this.screenContext = next;
  }

  private finishCancelled(
    task: ComputerTask,
    emit: (task: ComputerTask) => void,
    narrations: string[],
    text = "好，我停下了。",
  ): AgentRunResult {
    task.status = "cancelled";
    emit(task);
    return { task, text, narrations };
  }
}
