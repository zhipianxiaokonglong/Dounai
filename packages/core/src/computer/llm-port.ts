/**
 * 把 OmniNexus 的 `LLMAdapter` 接到 `AgentModelPort`。
 *
 * 工具定义与续传交换都走 `/v1/events` 的可选字段；聊天回合的既有请求不变。
 */

import type { LLMAdapter } from "../upstream/adapters.js";
import type {
  AgentModelPort,
  AgentModelReply,
  AgentModelRequest,
} from "./contract.js";

export interface LLMAgentModelPortOptions {
  /** 必须是模型层可接受的 UUID 会话 ID。 */
  sessionId: string;
  model?: string;
  promptProfile?: string;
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
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

export function createLLMAgentModelPort(
  llm: LLMAdapter,
  options: LLMAgentModelPortOptions,
): AgentModelPort {
  return {
    async plan(request: AgentModelRequest): Promise<AgentModelReply> {
      const final = await llm.runTurn(
        {
          eventId: newEventId(),
          // 首轮把目标作为用户文本；续传轮只靠 tool_exchange（空 parts 合法）。
          parts:
            request.round === 0
              ? [{ modality: "text", content: request.goal }]
              : [],
          sessionId: options.sessionId,
          ...(options.model ? { model: options.model } : {}),
          ...(options.promptProfile ? { promptProfile: options.promptProfile } : {}),
          tools: request.tools,
          ...(request.exchange.length ? { toolExchange: request.exchange } : {}),
        },
        {},
      );
      return {
        content: final.content,
        toolCalls: final.tool_calls ?? [],
        modelId: options.model ?? null,
      };
    },
  };
}
