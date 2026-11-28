import { describe, expect, it } from "vitest";
import { FakeAvatarOutput } from "../apps/web/src/avatar/output/fake.js";

describe("FakeAvatarOutput", () => {
  it("连接后返回能力并记录事件", async () => {
    const output = new FakeAvatarOutput({
      capabilities: { expressions: true, lipSync: "viseme", maxRateHz: 60 },
    });

    const capabilities = await output.connect({ driverId: "fake" });
    expect(capabilities.expressions).toBe(true);
    expect(capabilities.lipSync).toBe("viseme");
    expect(capabilities.maxRateHz).toBe(60);

    output.send({ type: "state", state: "default", at: 1 });
    expect(output.sent).toHaveLength(1);
    expect(await output.health()).toEqual({ ok: true });
  });

  it("连接失败可被上层捕获", async () => {
    const output = new FakeAvatarOutput({ failConnect: true });
    await expect(output.connect({ driverId: "fake" })).rejects.toThrow("connect failed");
    expect(await output.health()).toEqual({ ok: false, detail: "未连接" });
  });

  it("反向上报事件给监听者", () => {
    const output = new FakeAvatarOutput();
    const events: string[] = [];
    const off = output.onEvent((event) => events.push(event.type));
    output.emit({ type: "model", modelId: "m1" });
    off();
    output.emit({ type: "motion", name: "wave" });
    expect(events).toEqual(["model"]);
  });
});
