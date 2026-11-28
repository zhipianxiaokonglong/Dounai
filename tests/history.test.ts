import { describe, expect, it } from "vitest";
import { LocalHistoryStore } from "../apps/web/src/ui/history.js";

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

describe("LocalHistoryStore", () => {
  it("按会话读写，不串会话", () => {
    const storage = new MemoryStorage();
    const store = new LocalHistoryStore(storage as unknown as Storage);

    store.append("s1", { role: "user", text: "你好" });
    store.append("s1", { role: "assistant", text: "我在", hadAudio: true });
    store.append("s2", { role: "user", text: "另一段" });

    expect(store.load("s1").map((m) => m.text)).toEqual(["你好", "我在"]);
    expect(store.load("s2").map((m) => m.text)).toEqual(["另一段"]);
  });

  it("忽略损坏的历史数据", () => {
    const storage = new MemoryStorage();
    storage.setItem("dounai.history.s1", "{not-json");
    const store = new LocalHistoryStore(storage as unknown as Storage);
    expect(store.load("s1")).toEqual([]);
  });

  it("clear 只清目标会话", () => {
    const storage = new MemoryStorage();
    const store = new LocalHistoryStore(storage as unknown as Storage);
    store.append("s1", { role: "user", text: "a" });
    store.append("s2", { role: "user", text: "b" });

    store.clear("s1");

    expect(store.load("s1")).toEqual([]);
    expect(store.load("s2")).toHaveLength(1);
  });
});
