/**
 * Live2DViewerEX 真实驱动测试（需要 LVE 已启动）。
 *
 * 运行：
 *   $env:DOUNAI_LVE_URL="ws://127.0.0.1:39358/api"
 *   npx vitest run tests/integration/lve-live.test.ts
 */

import { describe, expect, it } from "vitest";
import { LveOutput } from "../../apps/web/src/avatar/output/lve.js";

const URL = process.env.DOUNAI_LVE_URL ?? "ws://127.0.0.1:10086/api";
const MODEL =
  process.env.DOUNAI_LVE_MODEL ??
  "D:\\steam\\steamapps\\common\\Live2DViewerEX\\bin\\start\\haru\\haru.model.json";

describe("Live2DViewerEX 真实驱动", () => {
  it("连接、切模型、表情、动作、断开", async (ctx) => {
    const output = new LveOutput();
    try {
      await output.connect({
        driverId: "lve",
        options: {
          url: URL,
          modelFile: MODEL,
          modelIndex: 0,
          expressionMap: { joy: 0 },
          stateMotions: { thinking: "idle" },
          connectTimeoutMs: 3_000,
        },
      });
    } catch {
      return ctx.skip();
    }

    expect((await output.health()).ok).toBe(true);
    output.send({ type: "emotion", emotion: "joy", intensity: 0.8, at: Date.now() });
    output.send({ type: "state", state: "thinking", at: Date.now() });
    output.send({ type: "motion", name: "tap" });
    output.send({ type: "emotion", emotion: null, intensity: 0, at: Date.now() });

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect((await output.health()).ok).toBe(true);
    await output.disconnect();
    expect((await output.health()).ok).toBe(false);
  }, 30_000);
});
