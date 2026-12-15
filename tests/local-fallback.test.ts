/**
 * T6 本地模型降级协议测试。
 *
 * 这里用返回纯文本（无 tool_calls）的假 OpenAI 兼容端点替身验证：
 * JSON 文本协议正常路径、解析失败重试一次/再次失败中止、无视觉文本地图路径、
 * AgentLoop 集成与模型能力解析。不进行真实 Ollama 实测（O2 暂缓）。
 */

import { describe, expect, it, vi } from "vitest";
import {
  AgentLoop,
  LOCAL_TEXT_MODEL_HINT,
  LocalProtocolError,
  buildLocalPrompt,
  createLocalTextModelPort,
  parseLocalProtocolReply,
  parseModels,
  toLLMToolDefinitions,
  type AgentModelRequest,
  type ApprovalPort,
  type ComputerUsePort,
  type LLMAdapter,
  type LLMEvent,
  type ModelEntry,
} from "@dounai/core";

function makeFakeLlm(replies: string[]) {
  const calls: Array<{ parts: unknown; tools?: unknown; toolExchange?: unknown }> = [];
  let index = 0;
  const runTurn = vi.fn(async (turn: Record<string, unknown>): Promise<LLMEvent> => {
    calls.push({
      parts: turn.parts,
      tools: turn.tools,
      toolExchange: turn.toolExchange,
    });
    const content = replies[Math.min(index, replies.length - 1)] ?? "";
    index += 1;
    return {
      event_id: `evt-${index}`,
      session_id: "sess-local",
      content,
      stream: false,
      tags: { emotion: "neutral", type: "text", intent: "reply" },
    };
  });
  return {
    llm: { runTurn } as unknown as LLMAdapter,
    calls,
    runTurn,
  };
}

function request(overrides: Partial<AgentModelRequest> = {}): AgentModelRequest {
  return {
    goal: "打开记事本",
    tools: toLLMToolDefinitions(),
    exchange: [],
    round: 0,
    ...overrides,
  };
}

function makeComputer() {
  const observe = vi.fn(async () => ({ ok: true, summary: "ok" }));
  const act = vi.fn(async () => ({ ok: true, summary: "ok" }));
  const port: ComputerUsePort = {
    health: vi.fn().mockResolvedValue({ ok: true }),
    observe,
    act,
    cancel: vi.fn(async () => undefined),
  };
  return { port, observe, act };
}

describe("本地 JSON 文本协议", () => {
  it("固定提示模板包含协议格式、可用工具与无视觉提示", () => {
    const prompt = buildLocalPrompt(request(), false);
    expect(prompt).toContain('{"tool":"<工具名>","arguments":{...}}');
    expect(prompt).toContain('{"final":"<给用户的最终回复>"}');
    expect(prompt).toContain("screen.look");
    expect(prompt).toContain(LOCAL_TEXT_MODEL_HINT);
    expect(prompt).toContain("不要传 include_screenshot=true");
    expect(prompt).toContain("任务目标：打开记事本");
    expect(LOCAL_TEXT_MODEL_HINT).toContain("准确率较低");
  });

  it("严格解析工具动作与最终回复，拒绝非 JSON/未知工具", () => {
    expect(parseLocalProtocolReply('{"tool":"screen.look","arguments":{"query":"x"}}')).toEqual({
      kind: "tool",
      name: "screen.look",
      args: { query: "x" },
    });
    expect(parseLocalProtocolReply('{"final":"好了"}')).toEqual({ kind: "final", text: "好了" });
    // 容忍模型偶尔包一层 JSON 代码围栏，但其他文本一律拒绝。
    expect(parseLocalProtocolReply('```json\n{"final":"ok"}\n```')).toEqual({
      kind: "final",
      text: "ok",
    });
    for (const bad of ["", "not json", "[]", '{"tool":"shell.exec","arguments":{}}']) {
      expect(() => parseLocalProtocolReply(bad)).toThrow(LocalProtocolError);
    }
    try {
      parseLocalProtocolReply('{"tool":"browser_execute_js","arguments":{}}');
    } catch (error) {
      expect((error as LocalProtocolError).code).toBe("unknown_tool");
    }
  });

  it("正常路径不发送 tools/toolExchange，只走纯文本请求", async () => {
    const fake = makeFakeLlm(['{"tool":"screen.look","arguments":{"query":"记事本"}}']);
    const port = createLocalTextModelPort(fake.llm, {
      sessionId: "00000000-0000-4000-8000-000000000001",
      model: "local:qwen",
    });
    const reply = await port.plan(request());
    expect(reply.toolCalls).toHaveLength(1);
    expect(reply.toolCalls[0]).toMatchObject({ name: "screen.look" });
    expect(JSON.parse(reply.toolCalls[0]!.arguments)).toMatchObject({ query: "记事本" });
    expect(reply.modelId).toBe("local:qwen");
    expect(fake.calls[0]?.tools).toBeUndefined();
    expect(fake.calls[0]?.toolExchange).toBeUndefined();
    const parts = fake.calls[0]?.parts as Array<{ modality: string; content: string }>;
    expect(parts[0]?.modality).toBe("text");
    expect(parts[0]?.content).toContain("严格 JSON");
  });

  it("解析失败自动纠正重试一次后成功", async () => {
    const fake = makeFakeLlm(["这不是 JSON", '{"final":"修复后回复"}']);
    const port = createLocalTextModelPort(fake.llm, { sessionId: "sess" });
    const reply = await port.plan(request());
    expect(reply.content).toBe("修复后回复");
    expect(reply.toolCalls).toEqual([]);
    expect(fake.runTurn).toHaveBeenCalledTimes(2);
    const secondParts = fake.calls[1]?.parts as Array<{ content: string }>;
    expect(secondParts[0]?.content).toContain("上一次输出无法解析");
  });

  it("连续两次解析失败抛 LocalProtocolError 中止", async () => {
    const fake = makeFakeLlm(["bad one", "bad two"]);
    const port = createLocalTextModelPort(fake.llm, { sessionId: "sess" });
    await expect(port.plan(request())).rejects.toMatchObject({
      name: "LocalProtocolError",
      code: "protocol_failed",
    });
    expect(fake.runTurn).toHaveBeenCalledTimes(2);
  });

  it("无视觉模型强制去掉 include_screenshot", async () => {
    const fake = makeFakeLlm([
      '{"tool":"screen.look","arguments":{"query":"按钮","include_screenshot":true}}',
    ]);
    const port = createLocalTextModelPort(fake.llm, {
      sessionId: "sess",
      visionSupported: false,
    });
    const reply = await port.plan(request());
    expect(JSON.parse(reply.toolCalls[0]!.arguments)).toEqual({
      query: "按钮",
      include_screenshot: false,
    });
  });

  it("与 AgentLoop 集成：文本协议工具动作→screen.look→最终回复", async () => {
    const fake = makeFakeLlm([
      '{"tool":"screen.look","arguments":{"query":"记事本"}}',
      '{"final":"屏幕上已经打开了记事本"}',
    ]);
    const port = createLocalTextModelPort(fake.llm, { sessionId: "sess" });
    const computer = makeComputer();
    const approvals: ApprovalPort = {
      request: vi.fn(async () => ({ approved: true, decision: "once" as const })),
    };
    const agent = new AgentLoop({ model: port, computer: computer.port, approvals });
    const result = await agent.run("看看记事本");
    expect(result.task.status).toBe("done");
    expect(result.text).toBe("屏幕上已经打开了记事本");
    expect(computer.observe).toHaveBeenCalledTimes(1);
    expect(computer.act).not.toHaveBeenCalled();
  });
});

describe("模型能力解析（supportsTools）", () => {
  it("parseModels 读取 capabilities.supportsTools 供降级选择", () => {
    const models = parseModels({
      models: [
        {
          id: "local:qwen",
          label: "Qwen local",
          providerKind: "builtin",
          providerName: "local",
          model: "qwen",
          capabilities: { inputModalities: ["text"], supportsTools: false },
          available: true,
        },
        {
          id: "deepseek:deepseek-chat",
          label: "DeepSeek Chat",
          providerKind: "builtin",
          providerName: "deepseek",
          model: "deepseek-chat",
          capabilities: { inputModalities: ["text"], supportsTools: true },
          available: true,
        },
      ],
    }) as ModelEntry[];
    expect(models[0]?.supportsTools).toBe(false);
    expect(models[1]?.supportsTools).toBe(true);
  });
});
