import { describe, expect, it } from "vitest";
import { AvatarBus } from "../apps/web/src/avatar/bus.js";
import { FakeAvatarOutput } from "../apps/web/src/avatar/output/fake.js";

describe("AvatarBus", () => {
  it("状态与情绪只在变化时下发", async () => {
    const primary = new FakeAvatarOutput({ id: "primary" });
    const bus = new AvatarBus([primary]);
    await bus.connect({ driverId: "primary" });

    bus.send({ type: "state", state: "default", at: 1 });
    bus.send({ type: "state", state: "default", at: 2 });
    bus.send({ type: "state", state: "talking", at: 3 });
    bus.send({ type: "emotion", emotion: "joy", intensity: 1, at: 4 });
    bus.send({ type: "emotion", emotion: "joy", intensity: 1, at: 5 });
    bus.send({ type: "emotion", emotion: "comfort", intensity: 1, at: 6 });

    expect(primary.sent.map((event) => event.type)).toEqual([
      "state",
      "state",
      "emotion",
      "emotion",
    ]);
  });

  it("speech 按 30 Hz 节流并丢弃 audioTime 回退的旧帧", async () => {
    let now = 1_000;
    const primary = new FakeAvatarOutput();
    const bus = new AvatarBus([primary], { now: () => now });
    await bus.connect({ driverId: "fake" });

    bus.send({ type: "speech", level: 0.2, audioTime: 0 });
    now += 10;
    bus.send({ type: "speech", level: 0.3, audioTime: 0.01 });
    now += 40;
    bus.send({ type: "speech", level: 0.4, audioTime: 0.04 });
    now += 40;
    bus.send({ type: "speech", level: 0.5, audioTime: 0.01 });

    expect(primary.sent).toHaveLength(2);
    expect(primary.sent.map((event) => event.type)).toEqual(["speech", "speech"]);
  });

  it("重播时 resetSpeechClock 允许 audioTime 从 0 重新开始", async () => {
    let now = 1_000;
    const primary = new FakeAvatarOutput();
    const bus = new AvatarBus([primary], { now: () => now });
    await bus.connect({ driverId: "fake" });

    bus.send({ type: "speech", level: 0.4, audioTime: 5 });
    now += 40;
    bus.send({ type: "speech", level: 0.5, audioTime: 0.01 });
    expect(primary.sent).toHaveLength(1);

    bus.resetSpeechClock();
    now += 40;
    bus.send({ type: "speech", level: 0.5, audioTime: 0.01 });
    expect(primary.sent).toHaveLength(2);
  });

  it("连接失败时按顺序回退到下一个 driver", async () => {
    const primary = new FakeAvatarOutput({ id: "primary", failConnect: true });
    const fallback = new FakeAvatarOutput({ id: "fallback" });
    const bus = new AvatarBus([primary, fallback]);

    const connection = await bus.connect({ driverId: "fake" });
    expect(connection?.output.meta.id).toBe("fallback");
    expect(bus.currentOutput()?.meta.id).toBe("fallback");
  });

  it("发送失败时异步切换 driver，不阻塞后续事件", async () => {
    const primary = new FakeAvatarOutput({ id: "primary", failSend: true });
    const fallback = new FakeAvatarOutput({ id: "fallback" });
    const bus = new AvatarBus([primary, fallback]);
    await bus.connect({ driverId: "fake" });

    bus.send({ type: "state", state: "talking", at: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    bus.send({ type: "motion", name: "wave", at: 2 });

    expect(bus.currentOutput()?.meta.id).toBe("fallback");
    expect(fallback.sent.some((event) => event.type === "motion")).toBe(true);
  });

  it("连接前的事件会排队，连接成功后补发", async () => {
    const primary = new FakeAvatarOutput();
    const bus = new AvatarBus([primary]);

    bus.send({ type: "state", state: "default", at: 1 });
    await bus.connect({ driverId: "fake" });

    expect(primary.sent).toHaveLength(1);
    expect(primary.sent[0]?.type).toBe("state");
  });
});
