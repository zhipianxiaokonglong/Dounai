/**
 * T2 接线纯逻辑测试：审批载荷映射、显式入口前缀、设置迁移、存在确认门禁。
 */

import { describe, expect, it, vi } from "vitest";
import {
  AgentLoop,
  DexKitComputerPort,
  type AgentModelReply,
  type ApprovalDecision,
  type ApprovalPort,
  type ApprovalRequest,
  type ComputerResult,
  type ComputerUsePort,
} from "@dounai/core";
import {
  ComputerBridge,
  mapBridgeDecision,
  mapDecisionToRust,
  parseComputerCommand,
  toBridgeApprovalPayload,
  type BridgeApprovalDecisionRaw,
} from "../apps/web/src/ui/computer-bridge.js";
import { DEFAULT_COMPUTER_SETTINGS, normalizeComputerSettings } from "../apps/web/src/ui/settings.js";

function makeModel(replies: AgentModelReply[]) {
  let index = 0;
  return {
    async plan() {
      const reply = replies[Math.min(index, replies.length - 1)]!;
      index += 1;
      return reply;
    },
  };
}

function makeComputer(result: ComputerResult = { ok: true, summary: "ok" }) {
  const observe = vi.fn(async () => result);
  const act = vi.fn(async () => result);
  const cancel = vi.fn(async () => undefined);
  const port: ComputerUsePort = {
    health: vi.fn().mockResolvedValue({ ok: true }),
    observe,
    act,
    cancel,
  };
  return { port, observe, act, cancel };
}

describe("显式入口前缀", () => {
  it("只识别「操作电脑：」/「操作电脑:」前缀，不做关键词自动识别", () => {
    expect(parseComputerCommand("操作电脑：打开记事本")).toBe("打开记事本");
    expect(parseComputerCommand("操作电脑: 打开记事本")).toBe("打开记事本");
    expect(parseComputerCommand("帮我点一下微信")).toBeNull();
    expect(parseComputerCommand(" 操作电脑：  ")).toBe("");
  });
});

describe("审批载荷映射", () => {
  it("把 AgentLoop 请求映射为 Rust 监督者 camelCase 载荷", () => {
    const req: ApprovalRequest = {
      taskId: "loop-task",
      kind: "tool_scope",
      summary: "在微信发送消息",
      actions: [{ tool: "pointer.click", arguments: { x: 10, y: 20 }, summary: "点击" }],
      target: "微信",
      context: {
        activeApp: "WeChat.exe",
        activeTitle: "微信",
        screenText: "发送消息",
        isPasswordField: false,
        modelReportedRisk: "low",
      },
      stepTokens: 1200,
    };
    const payload = toBridgeApprovalPayload(req, "rust-task-9");
    expect(payload).toMatchObject({
      taskId: "rust-task-9",
      tool: "pointer.click",
      kind: "tool_scope",
      arguments: { x: 10, y: 20 },
      summary: "在微信发送消息",
      target: "微信",
      stepTokens: 1200,
      preferWebview: true,
    });
    expect(payload.context?.activeApp).toBe("WeChat.exe");
    expect(payload.modelReportedRisk).toBe("low");
  });

  it("start_task/screen_share 使用固定 kind 并保留 Dounai 任务 ID（无 Rust 任务时）", () => {
    const presence = toBridgeApprovalPayload(
      { taskId: "loop-task", kind: "start_task", summary: "我已在电脑前，开始任务", actions: [] },
      null,
    );
    expect(presence).toMatchObject({
      taskId: "loop-task",
      tool: "task.start",
      kind: "start_task",
      arguments: {},
    });
    const share = toBridgeApprovalPayload(
      {
        taskId: "loop-task",
        kind: "screen_share",
        summary: "允许看屏幕吗",
        actions: [{ tool: "screen.look", arguments: {} }],
      },
      null,
    );
    expect(share).toMatchObject({ tool: "screen.look", kind: "screen_share" });
  });

  it("监督者裁决映射回 core 合同，并可回传用户选择", () => {
    const raw: BridgeApprovalDecisionRaw = {
      id: "approval-1",
      approved: true,
      decision: "allow_for_task",
      rememberForTask: true,
      acknowledgedRisk: false,
      riskLevel: "L2",
      riskCategory: "communication",
      blocked: false,
      source: "user",
    };
    const mapped = mapBridgeDecision(raw);
    expect(mapped).toMatchObject({
      approved: true,
      decision: "allow_for_task",
      rememberForTask: true,
      riskLevel: "L2",
      riskCategory: "communication",
      blocked: false,
      source: "user",
    });
    const rust = mapDecisionToRust(mapped);
    expect(rust).toEqual({
      approved: true,
      decision: "allow_for_task",
      rememberForTask: true,
      acknowledgedRisk: false,
    });
    const deny = mapDecisionToRust({ approved: false, reason: "user_denied" });
    expect(deny).toMatchObject({ approved: false, decision: "deny", reason: "user_denied" });
  });

  it("非 Tauri 环境下审批明确拒绝，不假装可用", async () => {
    const bridge = new ComputerBridge(async () => {
      throw new Error("should not be called");
    }, false);
    const decision = await bridge.requestApproval({
      taskId: "t1",
      kind: "screen_share",
      summary: "screen",
      actions: [],
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe("tauri_unavailable");
  });
});

describe("设置迁移（computer 配置）", () => {
  it("旧设置无 computer 字段时补默认值", () => {
    expect(normalizeComputerSettings(undefined)).toEqual(DEFAULT_COMPUTER_SETTINGS);
  });

  it("保留合法值、收敛越界/非法值", () => {
    expect(
      normalizeComputerSettings({
        enabled: false,
        policyMode: "ask_every" as never,
        dexkitUrl: " http://127.0.0.1:9999 ",
        readonly: true,
        cursorThresholdPx: 99999,
      }),
    ).toEqual({
      enabled: false,
      policyMode: "ask_every",
      dexkitUrl: "http://127.0.0.1:9999",
      readonly: true,
      cursorThresholdPx: 2000,
    });
    expect(normalizeComputerSettings({ policyMode: "bogus" as never }).policyMode).toBe("ask_once");
    expect(normalizeComputerSettings({ enabled: undefined }).enabled).toBe(true);
  });
});

describe("存在确认门禁与 DexKit 不可达负路径", () => {
  it("用户拒绝「我在电脑前」时任务不启动、不调用电脑端口", async () => {
    const computer = makeComputer();
    const approvals: ApprovalPort = {
      request: vi.fn(async () => ({ approved: false, decision: "deny" as const })),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([{ content: "ok", modelId: "fake", toolCalls: [] }]),
        computer: computer.port,
        approvals,
      },
      { requirePresenceConfirmation: true },
    );
    const result = await agent.run("打开记事本");
    expect(result.task.status).toBe("cancelled");
    expect(result.text).toContain("先不开始");
    expect(computer.observe).not.toHaveBeenCalled();
    expect(computer.act).not.toHaveBeenCalled();
    const req = (approvals.request as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as ApprovalRequest;
    expect(req.kind).toBe("start_task");
    expect(req.summary).toBe("我已在电脑前，开始任务");
  });

  it("确认后才进入工具循环", async () => {
    const computer = makeComputer();
    const decisions: ApprovalDecision[] = [
      { approved: true, decision: "once" },
      { approved: true, decision: "once" },
      { approved: true, decision: "allow" },
    ];
    const approvals: ApprovalPort = {
      request: vi.fn(async () => decisions.shift() ?? { approved: false }),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "screen.look", arguments: "{}" }],
          },
          { content: "好了", modelId: "fake", toolCalls: [] },
        ]),
        computer: computer.port,
        approvals,
      },
      { requirePresenceConfirmation: true, requireScreenShareApproval: true },
    );
    const result = await agent.run("看一下屏幕");
    expect(result.task.status).toBe("done");
    expect(result.text).toBe("好了");
    const calls = (approvals.request as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as ApprovalRequest,
    );
    expect(calls.map((request) => request.kind)).toEqual([
      "start_task",
      "screen_share",
      "tool_scope",
    ]);
    // 每一步工具调用都经过审批端口（监督者据此分类、硬拒与写审计）。
    expect(calls[2]).toMatchObject({
      tool: "screen.look",
      arguments: {},
      actions: [{ tool: "screen.look", arguments: {} }],
    });
    expect(computer.observe).toHaveBeenCalledTimes(1);
  });

  it("工具步骤被监督者拒绝时不执行动作并停在原地", async () => {
    const computer = makeComputer();
    const requested: ApprovalRequest[] = [];
    const approvals: ApprovalPort = {
      request: vi.fn(async (request: ApprovalRequest) => {
        requested.push(request);
        if (request.kind === "tool_scope") {
          return {
            approved: false,
            decision: "deny" as const,
            blocked: true,
            reason: "hard_deny: 敏感目录",
            riskLevel: "L3" as const,
            riskCategory: "file_data" as const,
          };
        }
        return { approved: true, decision: "once" as const };
      }),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "pointer.click", arguments: '{"x":120,"y":240}' }],
          },
        ]),
        computer: computer.port,
        approvals,
      },
      { requireScreenShareApproval: false },
    );
    const result = await agent.run("点一下");
    expect(result.task.status).toBe("cancelled");
    expect(result.task.steps[0]?.status).toBe("blocked");
    expect(result.task.steps[0]?.error).toContain("hard_deny");
    expect(result.text).toContain("同意");
    expect(computer.act).not.toHaveBeenCalled();
    expect(requested[0]).toMatchObject({
      tool: "pointer.click",
      arguments: { x: 120, y: 240 },
    });
  });

  it("screen.look 的截图数据不会内联回传给纯文本工具循环", async () => {
    const computer = makeComputer({
      ok: true,
      summary: "看到当前窗口",
      data: {
        text_map: "only text",
        screenshot: { mime: "image/png", data_url: "data:image/png;base64,AAAA", width: 2560, height: 1440 },
      },
    });
    const seenExchanges: Array<{ content: string }[]> = [];
    let round = 0;
    const model = {
      async plan(request: { exchange: Array<{ role: string; content?: string }> }) {
        seenExchanges.push(
          request.exchange
            .filter((entry) => entry.role === "tool")
            .map((entry) => ({ content: JSON.stringify(entry) })),
        );
        round += 1;
        if (round === 1) {
          return {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "screen.look", arguments: "{}" }],
          };
        }
        return { content: "好了", modelId: "fake", toolCalls: [] };
      },
    };
    const approvals: ApprovalPort = {
      request: vi.fn(async () => ({ approved: true, decision: "allow" as const })),
    };
    const agent = new AgentLoop({ model, computer: computer.port, approvals });
    const result = await agent.run("看一下");
    expect(result.task.status).toBe("done");
    const secondCallTool = seenExchanges[1]?.[0]?.content ?? "";
    expect(secondCallTool).toContain("only text");
    expect(secondCallTool).toContain("omitted");
    expect(secondCallTool).not.toContain("data:image");
  });

  it("screen.look 的活动窗口与文本地图会作为后续步骤的审批上下文", async () => {
    const computer = makeComputer({
      ok: true,
      data: {
        text_map: "Window: 确认支付",
        active_window: { title: "收银台 - 浏览器", app: "chrome.exe" },
      },
    });
    const requests: ApprovalRequest[] = [];
    const approvals: ApprovalPort = {
      request: vi.fn(async (request: ApprovalRequest) => {
        requests.push(request);
        return { approved: true, decision: "once" as const };
      }),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "screen.look", arguments: "{}" }],
          },
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c2", name: "pointer.click", arguments: '{"x":1,"y":2}' }],
          },
          { content: "好了", modelId: "fake", toolCalls: [] },
        ]),
        computer: computer.port,
        approvals,
      },
      { requireScreenShareApproval: false },
    );
    const result = await agent.run("读一下");
    expect(result.task.status).toBe("done");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.context).toBeUndefined();
    expect(requests[1]?.tool).toBe("pointer.click");
    expect(requests[1]?.context).toMatchObject({
      screenText: "Window: 确认支付",
      activeTitle: "收银台 - 浏览器",
      activeApp: "chrome.exe",
    });
  });

  it("忽略 Dounai 自身面板的观察结果，不把自身按钮文字当作目标屏幕内容", async () => {
    const replies = [
      { content: "", modelId: "fake", toolCalls: [{ id: "c1", name: "screen.look", arguments: "{}" }] },
      { content: "", modelId: "fake", toolCalls: [{ id: "c2", name: "screen.look", arguments: "{}" }] },
      { content: "", modelId: "fake", toolCalls: [{ id: "c3", name: "pointer.click", arguments: '{"x":1,"y":2}' }] },
      { content: "好了", modelId: "fake", toolCalls: [] },
    ];
    let index = 0;
    const model = { async plan() { return replies[Math.min(index++, replies.length - 1)]!; } };
    const results: ComputerResult[] = [
      { ok: true, data: { text_map: "Notepad content", active_window: { title: "笔记 - Notepad", app: "" } } },
      { ok: true, data: { text_map: "[button] 发送 [button] 发送图片", active_window: { title: "Dounai", app: "" } } },
      { ok: true },
    ];
    const observe = vi.fn(async () => results.shift() ?? { ok: true });
    const act = vi.fn(async () => ({ ok: true }));
    const port: ComputerUsePort = {
      health: vi.fn().mockResolvedValue({ ok: true }),
      observe,
      act,
      cancel: vi.fn(async () => undefined),
    };
    const requests: ApprovalRequest[] = [];
    const approvals: ApprovalPort = {
      request: vi.fn(async (request: ApprovalRequest) => {
        requests.push(request);
        return { approved: true, decision: "allow" as const };
      }),
    };
    const agent = new AgentLoop({ model, computer: port, approvals }, { requireScreenShareApproval: false });
    const result = await agent.run("读屏");
    expect(result.task.status).toBe("done");
    const clickReq = requests.find((r) => r.tool === "pointer.click");
    expect(clickReq?.context).toMatchObject({
      screenText: "Notepad content",
      activeTitle: "笔记 - Notepad",
    });
    expect(JSON.stringify(clickReq?.context)).not.toContain("发送");
  });

  it("连续 2 次工具失败即停并提示换模型/换说法", async () => {
    const computer = makeComputer({ ok: false, code: "action_failed" });
    const approvals: ApprovalPort = {
      request: vi.fn(async () => ({ approved: true, decision: "once" as const })),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "pointer.click", arguments: '{"x":1,"y":2}' }],
          },
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c2", name: "pointer.click", arguments: '{"x":3,"y":4}' }],
          },
        ]),
        computer: computer.port,
        approvals,
      },
      { maxConsecutiveFailures: 2 },
    );
    const result = await agent.run("点一下");
    expect(result.task.status).toBe("failed");
    expect(result.text).toContain("换个模型");
    expect(computer.act).toHaveBeenCalledTimes(2);
  });

  it("参数错误重试一次成功后继续完成，不触发连续失败终止", async () => {
    const computer = makeComputer();
    const approvals: ApprovalPort = {
      request: vi.fn(async () => ({ approved: true, decision: "once" as const })),
    };
    const agent = new AgentLoop(
      {
        model: makeModel([
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c1", name: "screen.look", arguments: "{bad json" }],
          },
          {
            content: "",
            modelId: "fake",
            toolCalls: [{ id: "c2", name: "screen.look", arguments: "{}" }],
          },
          { content: "看完了", modelId: "fake", toolCalls: [] },
        ]),
        computer: computer.port,
        approvals,
      },
      { maxConsecutiveFailures: 2 },
    );
    const result = await agent.run("看屏幕");
    expect(result.task.status).toBe("done");
    expect(result.text).toBe("看完了");
    expect(computer.observe).toHaveBeenCalledTimes(1);
    expect(result.task.steps[0]?.status).toBe("failed");
    expect(result.task.steps[1]?.status).toBe("succeeded");
  });

  it("DexKit 不可达时返回 adapter_unreachable 错误码而不是抛异常", async () => {
    const http = {
      request: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      requestStream: vi.fn(),
    };
    const port = new DexKitComputerPort("http://127.0.0.1:8104", http);
    const result = await port.observe({ tool: "screen.look", arguments: {} });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("adapter_unreachable");
    const health = await port.health();
    expect(health.ok).toBe(false);
    expect(health.status).toBe("unreachable");
  });
});
