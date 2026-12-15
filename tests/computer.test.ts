/**
 * 电脑操作模块（P0）测试。
 *
 * 全部使用假模型、假工具端口与假输出层：这里验证的是 Dounai 自己的
 * 规划→执行→审批→回复→播报链路，不触碰真实桌面。
 */

import { describe, expect, it, vi } from "vitest";
import {
  AgentLoop,
  DexKitComputerPort,
  RISK_CATEGORY_LABELS,
  RISK_LEVEL_LABELS,
  SEMANTIC_TOOLS,
  createLLMAgentModelPort,
  type AgentModelPort,
  type AgentModelReply,
  type AgentModelRequest,
  type ComputerActRequest,
  type ComputerObserveRequest,
  type ComputerResult,
  type ComputerUsePort,
  type LLMAdapter,
  type LLMEvent,
  type OutputEvent,
  Orchestrator,
  type ApprovalPort,
  type TurnSnapshot,
} from "@dounai/core";
import type { InputAdapter, OutputAdapter } from "@dounai/core";

function makeComputer(result: ComputerResult = { ok: true, summary: "ok" }) {
  const observe = vi.fn(
    async (_request: ComputerObserveRequest): Promise<ComputerResult> => result,
  );
  const act = vi.fn(async (_request: ComputerActRequest): Promise<ComputerResult> => result);
  const cancel = vi.fn(async (_taskId: string): Promise<void> => undefined);
  const port: ComputerUsePort = {
    health: vi.fn().mockResolvedValue({ ok: true, status: "ok" }),
    observe,
    act,
    cancel,
  };
  return { port, observe, act, cancel };
}

function scriptedModel(replies: AgentModelReply[]) {
  const requests: AgentModelRequest[] = [];
  const model: AgentModelPort = {
    async plan(request) {
      requests.push(request);
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
      if (!reply) throw new Error("no scripted reply");
      return reply;
    },
  };
  return { model, requests };
}

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, name, arguments: JSON.stringify(args) };
}

function makeOutputEvent(text: string, audioRef = "/api/v1/audio/x.mp3"): OutputEvent {
  return {
    event_id: "out-computer",
    text,
    audio_ref: audioRef,
    style: {
      emotion: "neutral",
      label: "中性",
      speed: 1,
      tone: "自然",
      description: "",
      pitch_semitones: 0,
      source_tag: "neutral",
      mapping_hit: true,
    },
    speech_text: text,
    audio_mime: "audio/mpeg",
    audio_format: "mp3",
    render: { type: "text", mode: "plain", language: null, blocks: [], copyable: false },
    route: { intent: "reply", destination: "ui.voice_reply", synthesize: true, reason: "" },
    provider: "edge",
    status: "synthesized",
    degraded: false,
    timings: { first_chunk_ms: 1, total_ms: 2 },
  };
}

function makeOrchestrator(computer?: AgentLoop) {
  const snapshots: TurnSnapshot[] = [];
  const input = {
    probe: vi.fn().mockResolvedValue(true),
  } as unknown as InputAdapter;
  const llm = {
    probe: vi.fn().mockResolvedValue(true),
  } as unknown as LLMAdapter;
  const output = {
    probe: vi.fn().mockResolvedValue(true),
    synthesize: vi.fn(async (request: { content: string }) =>
      makeOutputEvent(request.content),
    ),
    audioUrl: (ref: string | null) => (ref ? `http://127.0.0.1:8103${ref}` : null),
  } as unknown as OutputAdapter;
  const orchestrator = new Orchestrator(
    { input, llm, output },
    { onSnapshot: (snapshot) => snapshots.push(snapshot) },
    computer ? { computer } : {},
  );
  return { orchestrator, snapshots, output };
}

const approvalAll: ApprovalPort = {
  request: vi.fn().mockResolvedValue({ approved: true }),
};

describe("语义工具集", () => {
  it("只暴露 9 个语义工具，且只有 app.launch 默认需要审批", () => {
    expect(SEMANTIC_TOOLS.map((tool) => tool.name)).toEqual([
      "screen.look",
      "screen.focus",
      "pointer.click",
      "pointer.drag",
      "pointer.scroll",
      "keyboard.type",
      "keyboard.hotkey",
      "app.launch",
      "task.stop",
    ]);
    expect(SEMANTIC_TOOLS.filter((tool) => tool.requiresApproval).map((tool) => tool.name)).toEqual([
      "app.launch",
    ]);
  });

  it("9 个语义工具都有基准分级/分类（与 Rust 监督者映射一致）", () => {
    const mapping = SEMANTIC_TOOLS.map((tool) => [tool.name, tool.riskLevel, tool.riskCategory]);
    expect(mapping).toEqual([
      ["screen.look", "L0", "privacy_screen"],
      ["screen.focus", "L1", "privacy_screen"],
      ["pointer.click", "L1", "privacy_screen"],
      ["pointer.drag", "L1", "file_data"],
      ["pointer.scroll", "L1", "privacy_screen"],
      ["keyboard.type", "L1", "privacy_screen"],
      ["keyboard.hotkey", "L1", "privacy_screen"],
      ["app.launch", "L1", "install_change"],
      ["task.stop", "L0", "privacy_screen"],
    ]);
    for (const tool of SEMANTIC_TOOLS) {
      expect(RISK_LEVEL_LABELS[tool.riskLevel]).toBeTruthy();
      expect(RISK_CATEGORY_LABELS[tool.riskCategory]).toBeTruthy();
    }
  });
});

describe("AgentLoop", () => {
  it("走完「看一下→点一下→回复」并产生过程旁白", async () => {
    const computer = makeComputer({ ok: true, summary: "ok" });
    const { model, requests } = scriptedModel([
      { content: "", modelId: "fake", toolCalls: [call("c1", "screen.look", { query: "微信" })] },
      {
        content: "",
        modelId: "fake",
        toolCalls: [call("c2", "pointer.click", { x: 120, y: 240 })],
      },
      { content: "好了，已经帮你点开微信。", modelId: "fake", toolCalls: [] },
    ]);
    const agent = new AgentLoop(
      { model, computer: computer.port, approvals: approvalAll },
      { requireScreenShareApproval: false },
    );

    const taskEvents: string[] = [];
    const narrations: string[] = [];
    const result = await agent.run("帮我点一下微信", {
      onTask: (task) => taskEvents.push(task.status),
      onNarration: (text) => narrations.push(text),
    });

    expect(result.text).toBe("好了，已经帮你点开微信。");
    expect(result.task.status).toBe("done");
    expect(result.task.steps.map((step) => step.tool)).toEqual(["screen.look", "pointer.click"]);
    expect(computer.observe).toHaveBeenCalledTimes(1);
    expect(computer.act).toHaveBeenCalledTimes(1);
    expect(narrations.some((line) => line.includes("看看屏幕"))).toBe(true);
    expect(narrations.some((line) => line.includes("点屏幕"))).toBe(true);
    // 第二轮把工具结果作为续传交换回传，模型不靠猜。
    expect(requests[1]?.exchange.length).toBe(2);
    expect(requests[1]?.exchange[1]).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("app.launch 需要审批，拒绝时不会真的调用工具", async () => {
    const computer = makeComputer();
    const { model } = scriptedModel([
      { content: "", modelId: "fake", toolCalls: [call("c1", "app.launch", { target: "notepad" })] },
      { content: "好的，不打开。", modelId: "fake", toolCalls: [] },
    ]);
    const approvals: ApprovalPort = {
      request: vi.fn().mockResolvedValue({ approved: false, reason: "denied_by_user" }),
    };
    const agent = new AgentLoop({ model, computer: computer.port, approvals });

    const result = await agent.run("帮我打开记事本");

    expect(computer.act).not.toHaveBeenCalled();
    expect(result.task.steps[0]?.status).toBe("blocked");
    expect(result.task.status).toBe("cancelled");
    expect(result.text).toContain("同意");
  });

  it("模型越界调用未知工具时立即收敛，不执行任何动作", async () => {
    const computer = makeComputer();
    const { model } = scriptedModel([
      { content: "", modelId: "fake", toolCalls: [call("c1", "shell.exec", { cmd: "rm -rf" })] },
    ]);
    const agent = new AgentLoop({ model, computer: computer.port, approvals: approvalAll });

    const result = await agent.run("帮我清理文件");

    expect(computer.act).not.toHaveBeenCalled();
    expect(computer.observe).not.toHaveBeenCalled();
    expect(result.task.status).toBe("failed");
    expect(result.text).toContain("允许范围");
  });
});

describe("DexKitComputerPort", () => {
  it("读取 health 并映射工具信封", async () => {
    const calls: string[] = [];
    const http = {
      request: vi.fn(async (request: { url: string }) => {
        calls.push(request.url);
        if (request.url.endsWith("/v1/health")) {
          return {
            status: 200,
            body: JSON.stringify({
              status: "ok",
              contract_version: "1.0",
              adapter: { adapter: "mock", detail: "no real desktop" },
            }),
            headers: {},
            elapsedMs: 1,
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ ok: true, result: { elements: [{ ref: "e1" }] } }),
          headers: {},
          elapsedMs: 1,
        };
      }),
      requestStream: vi.fn(),
    };
    const port = new DexKitComputerPort("http://127.0.0.1:8104/", http);

    const health = await port.health();
    const result = await port.observe({ tool: "screen.look", arguments: { query: "微信" } });

    expect(health).toMatchObject({ ok: true, adapter: "mock", contractVersion: "1.0" });
    expect(result.ok).toBe(true);
    expect(result.summary).toContain("1 个可操作元素");
    expect(calls[1]).toBe("http://127.0.0.1:8104/v1/tools/screen.look");
  });

  it("工具失败信封转为稳定错误码，且 cancel 吞掉传输错误", async () => {
    const http = {
      request: vi.fn(async (request: { url: string }) => {
        if (request.url.includes("/tools/")) {
          return {
            status: 400,
            body: JSON.stringify({ ok: false, error: { code: "invalid_arguments" } }),
            headers: {},
            elapsedMs: 1,
          };
        }
        throw new Error("offline");
      }),
      requestStream: vi.fn(),
    };
    const port = new DexKitComputerPort("http://127.0.0.1:8104", http);

    const result = await port.act({ tool: "pointer.click", arguments: { x: "no" } });
    await expect(port.cancel("task-1")).resolves.toBeUndefined();

    expect(result).toEqual({ ok: false, code: "invalid_arguments" });
  });
});

describe("LLMAgentModelPort", () => {
  it("把语义工具定义与续传交换放进 runTurn 请求", async () => {
    const runTurn = vi.fn(
      async (_turn: {
        parts: unknown[];
        tools?: unknown;
        toolExchange?: unknown;
      }): Promise<LLMEvent> => ({
        event_id: "out-1",
        session_id: "sess-1",
        content: "好了",
        stream: false,
        tags: { emotion: "neutral", type: "text", intent: "reply" },
      }),
    );
    const llm = { runTurn } as unknown as LLMAdapter;
    const port = createLLMAgentModelPort(llm, { sessionId: "00000000-0000-4000-8000-000000000001" });
    const tools = [{ type: "function" as const, function: { name: "screen.look", description: "", parameters: {} } }];

    await port.plan({
      goal: "帮我点一下微信",
      tools,
      exchange: [
        { role: "assistant", tool_calls: [call("c1", "screen.look", { query: "微信" })] },
        { role: "tool", tool_call_id: "c1", name: "screen.look", content: "{\"ok\":true}" },
      ],
      round: 1,
    });

    const turn = runTurn.mock.calls[0]?.[0] as {
      parts: unknown[];
      tools?: unknown;
      toolExchange?: unknown;
    };
    expect(turn.parts).toEqual([]);
    expect(turn.tools).toEqual(tools);
    expect(turn.toolExchange).toHaveLength(2);
  });
});

describe("Orchestrator 电脑操作回合", () => {
  it("用 DexKitComputerPort 和假 HTTP 走完「看→点→回复→播报」", async () => {
    const urls: string[] = [];
    const http = {
      request: vi.fn(async (request: { url: string }) => {
        urls.push(request.url);
        if (request.url.includes("/tools/screen.look")) {
          return {
            status: 200,
            body: JSON.stringify({
              ok: true,
              result: {
                active_window: { title: "微信", app: "WeChat" },
                elements: [{ ref: "e1", label: "微信" }],
                truncated: false,
              },
            }),
            headers: {},
            elapsedMs: 1,
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ ok: true, result: { clicked: true } }),
          headers: {},
          elapsedMs: 1,
        };
      }),
      requestStream: vi.fn(),
    };
    const computer = new DexKitComputerPort("http://127.0.0.1:8104", http);
    const { model } = scriptedModel([
      { content: "", modelId: "fake", toolCalls: [call("c1", "screen.look", { query: "微信" })] },
      {
        content: "",
        modelId: "fake",
        toolCalls: [call("c2", "pointer.click", { x: 120, y: 240 })],
      },
      { content: "好了，已经帮你点开微信。", modelId: "fake", toolCalls: [] },
    ]);
    const agent = new AgentLoop({ model, computer, approvals: approvalAll });
    const { orchestrator, snapshots } = makeOrchestrator(agent);

    const snapshot = await orchestrator.submitComputerTask("帮我点一下微信");

    expect(snapshot.state).toBe("talking");
    expect(snapshot.text).toBe("好了，已经帮你点开微信。");
    expect(snapshot.audioRef).toBe("/api/v1/audio/x.mp3");
    expect(urls).toEqual([
      "http://127.0.0.1:8104/v1/tools/screen.look",
      "http://127.0.0.1:8104/v1/tools/pointer.click",
    ]);
    expect(snapshots.some((item) => item.state === "working")).toBe(true);
    expect(snapshots.some((item) => item.narration?.includes("看看屏幕"))).toBe(true);
  });

  it("订阅 AgentLoop 进展并在完成后合成语音", async () => {
    const computer = makeComputer();
    const { model } = scriptedModel([
      { content: "", modelId: "fake", toolCalls: [call("c1", "pointer.click", { x: 1, y: 2 })] },
      { content: "好了，已经点到了。", modelId: "fake", toolCalls: [] },
    ]);
    const agent = new AgentLoop({ model, computer: computer.port, approvals: approvalAll });
    const { orchestrator, snapshots, output } = makeOrchestrator(agent);

    const snapshot = await orchestrator.submitComputerTask("帮我点一下微信");

    expect(snapshot.state).toBe("talking");
    expect(snapshot.text).toBe("好了，已经点到了。");
    expect(snapshot.audioRef).toBe("/api/v1/audio/x.mp3");
    expect(snapshots.some((item) => item.state === "working")).toBe(true);
    expect(snapshots.some((item) => item.narration?.includes("点屏幕"))).toBe(true);
    expect(output.synthesize).toHaveBeenCalledOnce();
  });

  it("未注入 AgentLoop 时降级并给出 computer_unavailable 提示", async () => {
    const { orchestrator } = makeOrchestrator();

    const snapshot = await orchestrator.submitComputerTask("帮我点一下微信");

    expect(snapshot.state).toBe("degraded");
    expect(snapshot.notice?.code).toBe("computer_unavailable");
  });
});
