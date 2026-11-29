import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
} from "../apps/web/src/ui/settings.js";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

describe("settings migration", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("旧 lve* 顶层字段迁移到 driverConfigs.lve，表情序号清空", () => {
    localStorage.setItem(
      "dounai.settings.v1",
      JSON.stringify({
        avatarDriver: "lve",
        lveUrl: "ws://127.0.0.1:29358/api",
        lveModelFile: "D:\\models\\haru.model.json",
        lveStateMotions: { default: "idle", talking: "tap" },
        lveTalkingMotions: ["tap"],
        lveActionMotions: { nod: "tap" },
        lveExpressionMap: { joy: 2 },
      }),
    );

    const settings = loadSettings();
    const lve = settings.driverConfigs.lve as import("../apps/web/src/avatar/output/lve-config.js").LveDriverConfig;
    const profile =
      lve.profiles[lve.activeProfileId] ?? Object.values(lve.profiles)[0];

    expect(settings.avatarDriver).toBe("lve");
    expect(lve.url).toBe("ws://127.0.0.1:29358/api");
    expect(profile?.modelFile).toBe("D:\\models\\haru.model.json");
    expect(profile?.source).toBe("current");
    expect(profile?.actionMotions).toEqual({ nod: "tap" });
    // 旧 expId 与模型绑定，跨模型复用会串表情；迁移时清空。
    expect(profile?.expressionMap).toEqual({});
    expect(profile?.stateMotions.default).toBe("idle");
    expect(profile?.stateMotions.talking).toBe("tap");
    expect(profile?.talkingMotions).toEqual(["tap"]);
    expect("lveUrl" in settings).toBe(false);
  });

  it("保存后不再写回旧 lve* 顶层字段", () => {
    const settings = loadSettings();
    saveSettings({ ...settings, avatarDriver: "lve" });
    const raw = localStorage.getItem("dounai.settings.v1") ?? "";
    expect(raw).not.toContain("lveUrl");
    expect(raw).not.toContain("lveModelFile");
    expect(raw).not.toContain("lveActionMotions");
    expect(raw).toContain("driverConfigs");
  });

  it("默认设置没有 lve* 顶层字段", () => {
    for (const key of [
      "lveUrl",
      "lveModelFile",
      "lveStateMotions",
      "lveTalkingMotions",
      "lveActionMotions",
      "lveExpressionMap",
    ]) {
      expect(key in DEFAULT_SETTINGS).toBe(false);
    }
  });

  it("损坏 JSON 回默认且不崩溃", () => {
    localStorage.setItem("dounai.settings.v1", "{bad");
    const settings = loadSettings();
    expect(settings.avatarDriver).toBe("logo");
    expect(settings.driverConfigs.lve).toBeTruthy();
  });
});
