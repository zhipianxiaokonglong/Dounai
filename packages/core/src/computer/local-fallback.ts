/**
 * 本地模型降级协议（T6，DOM-free）。
 *
 * 适用：模型不支持工具调用（`supports_tools=false`）或不返回 `tool_calls`。
 * 约定：
 *  - 不向模型发送 `tools` / `tool_exchange`，改用固定提示词模板要求输出严格 JSON；
 *  - 允许两种回复：`{"tool":"<语义工具>","arguments":{...}}` 或 `{"final":"<回复>"}`；
 *  - 解析失败自动纠正重试一次，再次失败抛 `LocalProtocolError` 由 AgentLoop 中止并提示；
 *  - 无视觉模型只用 `screen.look` 的文本地图，强制去掉 `include_screenshot`；
 *  - O2 本地模型真跑暂缓（未提供 Ollama 环境），本协议以假端点测试验证。
 */

import type {
  LLMToolCall,
  LLMToolExchangeEntry,
  LLMToolDefinition,
} from "../contracts/index.js";
import type { LLMAdapter } from "../upstream/adapters.js";
import {
  semanticTool,
  type AgentModelPort,
  type AgentModelReply,
  type AgentModelRequest,
} from "./contract.js";

export const LOCAL_TEXT_MODEL_HINT = "本地模型只能读文本，准确率较低";
const MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_RESULT_CHARS = 8_000;

export class LocalProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LocalProtocolError";
    this.code = code;
  }
}

export interface LocalFallbackOptions {
  /** 必须是模型层可接受的 UUID 会话 ID。 */
  sessionId: string;
  model?: string;
  promptProfile?: string;
  /** false 时强制只用文本地图，不允许截图。默认 false（本地模型视为无视觉）。 */
  visionSupported?: boolean;
}

function newEventId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[已截断]`;
}

function describeExchange(exchange: LLMToolExchangeEntry[]): string {
  if (exchange.length === 0) return "（暂无）";
  const lines: string[] = [];
  for (const entry of exchange) {
    if (entry.role === "assistant") {
      for (const call of entry.tool_calls) {
        lines.push(`上一步动作：${call.name} ${call.arguments}`.trim());
      }
    } else {
      lines.push(`工具结果（${entry.name ?? "tool"}）：${clip(entry.content, MAX_RESULT_CHARS)}`);
    }
  }
  return clip(lines.join("\n"), MAX_TRANSCRIPT_CHARS);
}

function describeTools(tools: LLMToolDefinition[], visionSupported: boolean): string {
  return tools
    .map((tool) => {
      const params = Object.keys(
        (tool.function.parameters?.properties as Record<string, unknown> | undefined) ?? {},
      ).join(", ");
      const note =
        tool.function.name === "screen.look" && !visionSupported
          ? "（只返回文本地图，不要请求截图）"
          : "";
      return `- ${tool.function.name}(${params})${note}`;
    })
    .join("\n");
}

/** Build the fixed prompt template for one local-model planning round. */
export function buildLocalPrompt(
  request: AgentModelRequest,
  visionSupported = false,
): string {
  return [
    "你是一个不能调用原生工具协议的本地语言模型。只能输出严格 JSON，不要 Markdown 代码块，不要额外解释。",
    '输出格式二选一：{"tool":"<工具名>","arguments":{...}} 或 {"final":"<给用户的最终回复>"}。',
    visionSupported
      ? "你可以查看截图，但优先使用 screen.look 的文本地图定位元素。"
      : `你不能看图，只能使用 screen.look 返回的文本地图定位元素，不要传 include_screenshot=true。${LOCAL_TEXT_MODEL_HINT}。`,
    "",
    "可用语义工具：",
    describeTools(request.tools, visionSupported),
    "",
    `任务目标：${request.goal}`,
    `当前第 ${request.round + 1} 轮。`,
    "已发生的动作与工具结果：",
    describeExchange(request.exchange),
    "",
    "只输出 JSON：",
  ].join("\n");
}

export type LocalParsedReply =
  | { kind: "tool"; name: string; args: Record<string, unknown> }
  | { kind: "final"; text: string };

/** Strict parser for the JSON text protocol. */
export function parseLocalProtocolReply(content: string): LocalParsedReply {
  const trimmed = content.trim();
  if (!trimmed) throw new LocalProtocolError("empty_reply", "模型返回为空");
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutFence);
  } catch {
    throw new LocalProtocolError("invalid_json", "模型输出不是有效 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LocalProtocolError("invalid_shape", "模型输出必须是 JSON 对象");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.final === "string") {
    return { kind: "final", text: record.final };
  }
  if (typeof record.tool === "string") {
    const name = record.tool.trim();
    if (!semanticTool(name)) {
      throw new LocalProtocolError("unknown_tool", `模型输出了不允许的工具：${name}`);
    }
    const rawArgs = record.arguments ?? {};
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
      throw new LocalProtocolError("invalid_arguments", "arguments 必须是对象");
    }
    return { kind: "tool", name, args: { ...(rawArgs as Record<string, unknown>) } };
  }
  throw new LocalProtocolError("invalid_shape", "缺少 tool 或 final 字段");
}

function sanitizeLocalArguments(
  tool: string,
  args: Record<string, unknown>,
  visionSupported: boolean,
): Record<string, unknown> {
  if (tool === "screen.look" && !visionSupported) {
    return { ...args, include_screenshot: false };
  }
  return args;
}

export function createLocalTextModelPort(
  llm: LLMAdapter,
  options: LocalFallbackOptions,
): AgentModelPort {
  const visionSupported = options.visionSupported === true;
  let counter = 0;
  return {
    async plan(request: AgentModelRequest): Promise<AgentModelReply> {
      const basePrompt = buildLocalPrompt(request, visionSupported);
      let lastInvalid = "";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const prompt =
          attempt === 0
            ? basePrompt
            : `${basePrompt}\n\n上一次输出无法解析为协议 JSON：\n${clip(lastInvalid, 500)}\n请只输出一个符合格式的 JSON 对象：`;
        const final = await llm.runTurn(
          {
            eventId: newEventId(),
            parts: [{ modality: "text", content: prompt }],
            sessionId: options.sessionId,
            ...(options.model ? { model: options.model } : {}),
            ...(options.promptProfile ? { promptProfile: options.promptProfile } : {}),
            // 关键：本地协议不发送 tools / toolExchange，不静默丢工具。
          },
          {},
        );
        try {
          const parsed = parseLocalProtocolReply(final.content);
          if (parsed.kind === "final") {
            return {
              content: parsed.text,
              toolCalls: [],
              modelId: options.model ?? null,
            };
          }
          const args = sanitizeLocalArguments(parsed.name, parsed.args, visionSupported);
          counter += 1;
          const toolCall: LLMToolCall = {
            id: `local-${request.round}-${counter}`,
            name: parsed.name,
            arguments: JSON.stringify(args),
          };
          return {
            content: "",
            toolCalls: [toolCall],
            modelId: options.model ?? null,
          };
        } catch (error) {
          if (!(error instanceof LocalProtocolError)) throw error;
          lastInvalid = final.content;
          if (attempt === 1) {
            throw new LocalProtocolError(
              "protocol_failed",
              `本地模型连续两次未按 JSON 协议回复（${error.code}）`,
            );
          }
        }
      }
      throw new LocalProtocolError("protocol_failed", "本地模型未按 JSON 协议回复");
    },
  };
}
