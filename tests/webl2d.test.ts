/**
 * 内置 Live2D 窗口（webl2d）驱动与纯逻辑用例。
 *
 * 不加载 pixi：只测 webl2d-config 的配置/清单/映射/能力推导，
 * 以及 Webl2dOutput 与主进程桥的交互（注入 invoke/listen/emit）。
 */

import { describe, expect, it, vi } from "vitest";
import {
  createModelEntry,
  deriveCapabilities,
  normalizeModelEntry,
  parseModel3Json,
  readWebl2dConfig,
  resolveExpression,
  resolveMotion,
  talkingMotionsFor,
  translateEvent,
  type Webl2dManifest,
} from "../apps/web/src/avatar/output/webl2d-config.js";
import {
  L2D_CAPS_CHANNEL,
  L2D_CAPS_REQUEST_CHANNEL,
  L2D_EVENT_CHANNEL,
  Webl2dOutput,
} from "../apps/web/src/avatar/output/webl2d.js";

const MANIFEST: Webl2dManifest = parseModel3Json({
  FileReferences: {
    Motions: {
      Idle: [{ File: "motions/idle_01.motion3.json" }],
      TapBody: [{ File: "motions/tap_01.motion3.json" }, { File: "motions/tap_02.motion3.json" }],
    },
    Expressions: [
      { Name: "微笑", File: "expressions/f01.exp3.json" },
      { Name: "生气", File: "expressions/f02.exp3.json" },
    ],
    Layout: { Height: 3 },
  },
});

const MODEL = createModelEntry("haru", "C:\\models\\haru", "haru.model3.json", "Haru");

describe("webl2d 配置", () => {
  it("归一化缺失字段并夹紧范围", () => {
    const entry = normalizeModelEntry({ id: "m", dir: "D:\\m", modelJson: "a\\b.model3.json", scale: 99 }, "m");
    expect(entry.modelJson).toBe("a/b.model3.json");
    expect(entry.scale).toBeLessThanOrEqual(4);
    expect(entry.autoIdle).toBe(true);
  });

  it("readWebl2dConfig 过滤不完整记录并回退 active", () => {
    const config = readWebl2dConfig({
      activeModelId: "missing",
      models: {
        bad: { id: "bad", dir: "", modelJson: "" },
        good: { id: "good", dir: "D:\\g", modelJson: "g.model3.json" },
      },
    });
    expect(Object.keys(config.models)).toEqual(["good"]);
    expect(config.activeModelId).toBe("good");
  });

  it("无配置时 activeModel 为空", () => {
    expect(activeModelEmpty()).toBeNull();
  });

  function activeModelEmpty() {
    const config = readWebl2dConfig(undefined);
    return config.models[config.activeModelId] ?? null;
  }
});

describe("model3.json 清单解析", () => {
  it("解析动作组 / 表情 / 画布高", () => {
    expect(MANIFEST.motions.map((group) => group.group)).toEqual(["Idle", "TapBody"]);
    expect(MANIFEST.expressions).toHaveLength(2);
    expect(MANIFEST.canvasHeight).toBe(3);
  });

  it("空对象给空清单", () => {
    const empty = parseModel3Json(null);
    expect(empty.motions).toEqual([]);
    expect(empty.expressions).toEqual([]);
  });
});

describe("motion / expression 解析", () => {
  it("按下标与文件名解析 motion", () => {
    expect(resolveMotion(MANIFEST, "TapBody/1")).toEqual({ group: "TapBody", index: 1 });
    expect(resolveMotion(MANIFEST, "TapBody/tap_02.motion3.json")).toEqual({
      group: "TapBody",
      index: 1,
    });
    expect(resolveMotion(MANIFEST, "Nope/0")).toBeNull();
  });

  it("按名称与文件名解析表情", () => {
    expect(resolveExpression(MANIFEST, "微笑")).toBe("expressions/f01.exp3.json");
    expect(resolveExpression(MANIFEST, "f02.exp3.json")).toBe("expressions/f02.exp3.json");
    expect(resolveExpression(MANIFEST, "没有")).toBeNull();
  });
});

describe("能力推导", () => {
  it("只声明已映射的动作与情绪", () => {
    const entry = normalizeModelEntry(
      {
        ...MODEL,
        actionMotions: { nod: "TapBody/0", wave: "未映射组/0" },
        expressionMap: { joy: "微笑", anger: "没有的表情" },
      },
      "haru",
    );
    const caps = deriveCapabilities(entry, MANIFEST);
    expect(caps.actions).toEqual(["nod"]);
    expect(caps.emotions).toEqual(["joy"]);
    expect(caps.lipSync).toBe("envelope");
    expect(caps.audioPlayback).toBe("host");
    expect(caps.modelSwitch).toBe(true);
  });
});

describe("事件翻译", () => {
  it("talking 启动循环、其他状态清表情", () => {
    const start = translateEvent({ type: "state", state: "talking", at: 0 }, MODEL, MANIFEST);
    expect(start).toEqual([{ kind: "startTalking" }]);
    const idle = translateEvent({ type: "state", state: "default", at: 0 }, MODEL, MANIFEST);
    expect(idle).toEqual([{ kind: "stopTalking" }, { kind: "clearExpression" }]);
  });

  it("emotion 映射表情，null 清表情", () => {
    const joy = normalizeModelEntry(
      { ...MODEL, expressionMap: { joy: "微笑" } },
      "haru",
    );
    expect(translateEvent({ type: "emotion", emotion: "joy", intensity: 1, at: 0 }, joy, MANIFEST)).toEqual([
      { kind: "expression", file: "expressions/f01.exp3.json" },
    ]);
    expect(translateEvent({ type: "emotion", emotion: null, intensity: 1, at: 0 }, joy, MANIFEST)).toEqual([
      { kind: "clearExpression" },
    ]);
  });

  it("action 映射 motion，speech 输出口型电平并夹紧", () => {
    const entry = normalizeModelEntry({ ...MODEL, actionMotions: { nod: "TapBody/0" } }, "haru");
    expect(translateEvent({ type: "action", id: "nod", timing: "start", intensity: 1, at: 0 }, entry, MANIFEST)).toEqual([
      { kind: "motion", group: "TapBody", index: 0, priority: "force" },
    ]);
    expect(translateEvent({ type: "speech", level: 2, audioTime: 0 }, entry, MANIFEST)).toEqual([
      { kind: "mouth", level: 1 },
    ]);
  });

  it("talking 循环：配置优先，autoIdle 用 Idle 组", () => {
    const withIdle = talkingMotionsFor(MODEL, MANIFEST);
    expect(withIdle).toEqual([{ group: "Idle", index: 0 }]);
    const custom = talkingMotionsFor(
      normalizeModelEntry({ ...MODEL, talkingMotions: ["TapBody/1"] }, "haru"),
      MANIFEST,
    );
    expect(custom).toEqual([{ group: "TapBody", index: 1 }]);
    const disabled = talkingMotionsFor(
      normalizeModelEntry({ ...MODEL, autoIdle: false }, "haru"),
      MANIFEST,
    );
    expect(disabled).toEqual([]);
  });
});

describe("Webl2dOutput 驱动", () => {
  interface Harness {
    output: Webl2dOutput;
    invoke: ReturnType<typeof vi.fn>;
    emit: ReturnType<typeof vi.fn>;
    fireCaps(payload: unknown): void;
  }

  function createHarness(options?: { connectTimeoutMs?: number }): Harness {
    let capsHandler: ((payload: unknown) => void) | null = null;
    const invoke = vi.fn().mockResolvedValue(undefined);
    const emit = vi.fn().mockResolvedValue(undefined);
    const listen = vi.fn((event: string, handler: (payload: unknown) => void) => {
      if (event === L2D_CAPS_CHANNEL) capsHandler = handler;
      return () => undefined;
    });
    const output = new Webl2dOutput({
      invoke,
      emit,
      listen: listen as unknown as (event: string, handler: (payload: unknown) => void) => () => void,
      ...options,
    });
    return {
      output,
      invoke,
      emit,
      fireCaps(payload) {
        capsHandler?.(payload);
      },
    };
  }

  it("connect 打开窗口并等能力回报，send 走事件通道", async () => {
    const harness = createHarness();
    const capsPromise = harness.output.connect({ driverId: "webl2d", config: {} });
    // connect 先 await invoke（微任务），waitForCaps 注册完 listen 后才能喂 caps
    await Promise.resolve();
    await Promise.resolve();
    harness.fireCaps({
      contractVersion: 1,
      modelId: "haru",
      actions: ["nod"],
      emotions: ["joy"],
      maxRateHz: 30,
    });
    const caps = await capsPromise;

    expect(harness.invoke).toHaveBeenCalledWith("l2d_window_open");
    expect(caps.actions).toEqual(["nod"]);
    expect(caps.emotions).toEqual(["joy"]);
    expect(caps.lipSync).toBe("envelope");
    expect(caps.audioPlayback).toBe("host");
    expect(caps.transport).toBe("inproc");

    harness.output.send({ type: "speech", level: 0.5, audioTime: 1 });
    expect(harness.emit).toHaveBeenCalledWith(L2D_EVENT_CHANNEL, {
      type: "speech",
      level: 0.5,
      audioTime: 1,
    });
  });

  it("非语义的 caps 回报被忽略，继续等待", async () => {
    const harness = createHarness();
    const capsPromise = harness.output.connect({ driverId: "webl2d", config: {} });
    await Promise.resolve();
    await Promise.resolve();
    harness.fireCaps({ garbage: true });
    harness.fireCaps({
      contractVersion: 1,
      modelId: "haru",
      actions: [],
      emotions: [],
      maxRateHz: 30,
    });
    const caps = await capsPromise;
    // 映射后的 caps 不含 modelId；原始回报存在 capabilitiesSnapshot
    expect(harness.output.capabilitiesSnapshot()?.modelId).toBe("haru");
    expect(caps.actions).toEqual([]);
  });

  it("窗口未回报能力时 connect 超时失败", async () => {
    const harness = createHarness({ connectTimeoutMs: 10 });
    await expect(harness.output.connect({ driverId: "webl2d", config: {} })).rejects.toThrow(/超时/);
  }, 2_000);

  it("connect 主动请求能力回报（窗口已存在时也能拿到 caps）", async () => {
    const harness = createHarness();
    const capsPromise = harness.output.connect({ driverId: "webl2d", config: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.emit).toHaveBeenCalledWith(L2D_CAPS_REQUEST_CHANNEL);
    harness.fireCaps({ contractVersion: 1, modelId: "m", actions: [], emotions: [], maxRateHz: 30 });
    await capsPromise;
  });

  it("未连接时 send 抛错（触发 AvatarBus 回退）", () => {
    const harness = createHarness();
    expect(() => harness.output.send({ type: "state", state: "default", at: 0 })).toThrow(/未连接/);
  });

  it("health 依赖窗口存在状态", async () => {
    const harness = createHarness();
    expect((await harness.output.health()).ok).toBe(false);

    const capsPromise = harness.output.connect({ driverId: "webl2d", config: {} });
    await Promise.resolve();
    await Promise.resolve();
    harness.fireCaps({ contractVersion: 1, modelId: "m", actions: [], emotions: [], maxRateHz: 30 });
    await capsPromise;

    harness.invoke.mockResolvedValue({ exists: true, visible: true });
    expect((await harness.output.health()).ok).toBe(true);
    harness.invoke.mockResolvedValue({ exists: false, visible: false });
    const health = await harness.output.health();
    expect(health.ok).toBe(false);
  });

  it("caps 通道名约定", () => {
    expect(L2D_CAPS_CHANNEL).toBe("dounai://l2d-caps");
  });
});
