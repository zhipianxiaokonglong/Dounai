import { describe, expect, it, vi } from "vitest";
import { LocalHistoryStore } from "../apps/web/src/ui/history.js";
import { TurnRunner } from "../apps/web/src/ui/turn-runner.js";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function fakeOrchestrator(snapshot: unknown) {
  return {
    currentSessionId: () => "s1",
    submit: vi.fn().mockResolvedValue(snapshot),
  } as never;
}

describe("TurnRunner", () => {
  it("先记录用户消息，再记录完整回答", async () => {
    const storage = new MemoryStorage();
    const history = new LocalHistoryStore(storage as unknown as Storage);
    const snapshot = {
      text: "回答",
      emotion: "comfort",
      audioRef: "/api/v1/audio/a.wav",
      state: "talking",
    };
    const orchestrator = fakeOrchestrator(snapshot);
    const runner = new TurnRunner(orchestrator, history);

    await runner.run({
      payload: { kind: "text", text: "你好" },
      userText: "你好",
      modality: "text",
    });

    const messages = history.load("s1");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[1]?.text).toBe("回答");
    expect(messages[1]?.hadAudio).toBe(true);
  });

  it("降级且没有文本时不写入回答，但保留用户消息", async () => {
    const storage = new MemoryStorage();
    const history = new LocalHistoryStore(storage as unknown as Storage);
    const orchestrator = fakeOrchestrator({
      text: "",
      emotion: null,
      audioRef: null,
      state: "degraded",
    });
    const runner = new TurnRunner(orchestrator, history);

    await runner.run({
      payload: { kind: "image", bytes: new Uint8Array([1]), mime: "image/png" },
      userText: "🖼 图片",
      modality: "image",
    });

    const messages = history.load("s1");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
  });
});
