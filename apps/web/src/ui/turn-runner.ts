/**
 * 回合入口：统一「记录用户消息 → 调编排器 → 记录回答」。
 *
 * 目的不是再包一层，而是把与 DOM 无关的回合流程从 main.ts 拿出来，
 * 这样历史写入、模态、失败时的半成品文本都能单独测试。
 */

import type { Orchestrator, SubmitPayload, TurnSnapshot } from "@dounai/core";
import type { LocalHistoryStore } from "./history.js";

export interface TurnRequest {
  payload: SubmitPayload;
  userText: string;
  modality: "text" | "image" | "audio";
  options?: { promptProfile?: string; model?: string; avatarActions?: string[] };
}

export class TurnRunner {
  constructor(
    private readonly orchestrator: Orchestrator,
    private readonly history: LocalHistoryStore,
  ) {}

  async run(request: TurnRequest): Promise<TurnSnapshot> {
    const sessionId = this.orchestrator.currentSessionId();
    this.history.append(sessionId, {
      role: "user",
      text: request.userText,
      modality: request.modality,
    });

    const snapshot = await this.orchestrator.submit(request.payload, request.options ?? {});

    if (snapshot.text.trim()) {
      this.history.append(sessionId, {
        role: "assistant",
        text: snapshot.text,
        emotion: snapshot.emotion,
        hadAudio: Boolean(snapshot.audioRef),
      });
    }
    return snapshot;
  }
}
