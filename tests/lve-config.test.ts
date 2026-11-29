import { describe, expect, it } from "vitest";
import {
  activeProfile,
  createCurrentProfile,
  normalizeProfile,
  readLveConfig,
  upsertProfile,
} from "../apps/web/src/avatar/output/lve-config.js";

describe("LVE driver config", () => {
  it("旧单模型字段迁移为一个 profile", () => {
    const config = readLveConfig({
      url: "ws://127.0.0.1:1234/api",
      modelFile: "a.model.json",
      useCurrentModel: false,
      actionMotions: { nod: "tap" },
      stateMotions: { talking: "tap" },
    });
    const profile = activeProfile(config);
    expect(config.url).toBe("ws://127.0.0.1:1234/api");
    expect(profile.source).toBe("local");
    expect(profile.modelFile).toBe("a.model.json");
    expect(profile.actionMotions).toEqual({ nod: "tap" });
    expect(profile.stateMotions.talking).toBe("tap");
    expect(profile.expressionMap).toEqual({});
  });

  it("多模型 profile 互不污染，activeProfileId 决定当前模型", () => {
    let config = readLveConfig({});
    const local = normalizeProfile(
      {
        id: "local-a",
        label: "A",
        source: "local",
        modelFile: "a.model.json",
        actionMotions: { nod: "tap" },
        expressionMap: { joy: "f01.exp.json" },
        expressionFiles: ["f01.exp.json"],
      },
      "local-a",
    );
    const manual = createCurrentProfile("manual-b", "工坊 B");

    config = upsertProfile(config, local, true);
    config = upsertProfile(config, manual);
    expect(activeProfile(config).id).toBe("local-a");
    expect(config.profiles["local-a"]?.actionMotions).toEqual({ nod: "tap" });
    expect(config.profiles["manual-b"]?.source).toBe("current");

    config = { ...config, activeProfileId: "manual-b" };
    expect(activeProfile(config).id).toBe("manual-b");
    expect(config.profiles["local-a"]?.expressionFiles).toEqual(["f01.exp.json"]);
  });

  it("旧 profiles 与顶层 lipSync/useCurrentModel 合并", () => {
    const config = readLveConfig({
      useCurrentModel: false,
      modelFile: "a.model.json",
      modelLipSync: true,
      profiles: {
        "a.model.json": {
          modelFile: "a.model.json",
          actionMotions: { nod: "tap" },
          expressionMap: {},
          expressionFiles: [],
          updatedAt: 1,
        },
      },
    });
    const profile = activeProfile(config);
    expect(profile.source).toBe("local");
    expect(profile.lipSync).toBe(true);
    expect(profile.actionMotions).toEqual({ nod: "tap" });
  });

  it("缺字段补默认", () => {
    const profile = normalizeProfile({ id: "x", label: "X", source: "current" }, "x");
    expect(profile.actionMotions).toEqual({});
    expect(profile.expressionMap).toEqual({});
    expect(profile.stateMotions.talking).toBe("tap");
    expect(profile.talkingMotions).toEqual(["tap", "idle"]);
    expect(profile.lipSync).toBeNull();
  });
});
