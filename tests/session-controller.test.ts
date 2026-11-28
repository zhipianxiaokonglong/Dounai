import { describe, expect, it, vi } from "vitest";

import {
  Orchestrator,
  type CatalogPort,
  type InputAdapter,
  type LLMAdapter,
  type ModelEntry,
  type OutputAdapter,
  type PromptProfile,
  type SessionStore,
} from "@dounai/core";

class MemorySessionStore implements SessionStore {
  private value: string | null;

  constructor(initial: string | null = null) {
    this.value = initial;
  }

  current(): string | null {
    return this.value;
  }

  newId(): string {
    this.value = `new-${Math.random().toString(16).slice(2)}`;
    return this.value;
  }

  set(id: string): void {
    this.value = id;
  }

  clear(): void {
    this.value = null;
  }
}

const MODELS: ModelEntry[] = [];
const PROFILES: PromptProfile[] = [
  { id: "builtin:default", name: "默认", description: "", builtin: true, activeVersion: 1 },
];

function makeOrchestrator(store: SessionStore, catalog?: CatalogPort) {
  const input = {
    probe: vi.fn().mockResolvedValue(true),
    submitText: vi.fn().mockResolvedValue({
      event: {
        event_id: "in-1",
        timestamp: "2026-11-28T00:00:00Z",
        modality: "text",
        content: "hi",
        metadata: {
          asr_text: "",
          voiceprint_event: "none",
          model_capabilities: ["text"],
          asr_status: "completed",
        },
      },
      degraded: { degraded: false, provider: "", model: null, voiceprintChecked: false, requestId: null },
    }),
  } as unknown as InputAdapter;

  const llm = {
    probe: vi.fn().mockResolvedValue(true),
    listModels: vi.fn().mockResolvedValue(MODELS),
    listPromptProfiles: vi.fn().mockResolvedValue(PROFILES),
    runTurn: vi.fn().mockResolvedValue({
      event_id: "e1",
      session_id: "s1",
      content: "ok",
      stream: false,
      tags: { emotion: "neutral", type: "text", intent: "reply" },
    }),
  } as unknown as LLMAdapter;

  const output = {
    probe: vi.fn().mockResolvedValue(true),
    synthesize: vi.fn().mockResolvedValue({
      event_id: "e1",
      status: "text_only",
      text: "ok",
      audio_ref: null,
      style: {},
      route: { synthesize: false },
      render: { type: "text" },
      degraded: false,
    }),
  } as unknown as OutputAdapter;

  const snapshots: unknown[] = [];
  const orchestrator = new Orchestrator(
    { input, llm, output },
    { onSnapshot: (snapshot) => snapshots.push(snapshot) },
    { sessions: store, ...(catalog ? { catalog } : {}) },
  );
  return { orchestrator, input, llm, output, snapshots };
}

describe("SessionStore / newSession", () => {
  it("启动时复用已持久化的会话 ID", () => {
    const store = new MemorySessionStore("11111111-1111-4111-8111-111111111111");
    const { orchestrator } = makeOrchestrator(store);
    expect(orchestrator.currentSessionId()).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("newSession 重置快照并更换、持久化 ID", async () => {
    const store = new MemorySessionStore();
    const { orchestrator } = makeOrchestrator(store);
    const before = orchestrator.currentSessionId();

    const next = orchestrator.newSession();

    expect(next).not.toBe(before);
    expect(store.current()).toBe(next);
    expect(orchestrator.getSnapshot().text).toBe("");
    expect(orchestrator.getSnapshot().notice).toBeNull();
  });

  it("submit 不带 sessionId 时使用 store 中的 ID", async () => {
    const store = new MemorySessionStore("22222222-2222-4222-8222-222222222222");
    const { orchestrator, llm } = makeOrchestrator(store);

    await orchestrator.submit("hi");

    const sent = vi.mocked(llm.runTurn).mock.calls[0]![0];
    expect(sent.sessionId).toBe("22222222-2222-4222-8222-222222222222");
  });
});

describe("CatalogPort / 提示词回退", () => {
  it("目录查询走注入的 CatalogPort", async () => {
    const catalog: CatalogPort = {
      listModels: vi.fn().mockResolvedValue(MODELS),
      listPromptProfiles: vi.fn().mockResolvedValue(PROFILES),
    };
    const { orchestrator, llm } = makeOrchestrator(new MemorySessionStore(), catalog);

    await orchestrator.listModels();
    await orchestrator.listPromptProfiles();

    expect(catalog.listModels).toHaveBeenCalledOnce();
    expect(catalog.listPromptProfiles).toHaveBeenCalledOnce();
    expect(llm.listModels).not.toHaveBeenCalled();
  });

  it("存在的提示词原样返回，失效的返回 structured notice", async () => {
    const { orchestrator } = makeOrchestrator(new MemorySessionStore());
    await orchestrator.refreshPromptProfiles();

    expect(orchestrator.resolvePromptProfile("builtin:default")).toEqual({
      profile: "builtin:default",
      stale: undefined,
      notice: null,
    });

    const stale = orchestrator.resolvePromptProfile("custom:gone");
    expect(stale.profile).toBeUndefined();
    expect(stale.stale).toBe("custom:gone");
    expect(stale.notice?.code).toBe("prompt_stale");
    expect(stale.notice?.params).toEqual({ profile: "custom:gone" });
  });

  it("目录未加载时不拦未知提示词（交给上游判定）", () => {
    const { orchestrator } = makeOrchestrator(new MemorySessionStore());
    expect(orchestrator.resolvePromptProfile("custom:maybe").profile).toBe("custom:maybe");
  });
});
