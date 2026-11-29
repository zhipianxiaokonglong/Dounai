import { describe, expect, it } from "vitest";
import {
  allowedActions,
  isSemanticEvent,
  type AvatarAdapterConfig,
  type AvatarAdapterV1,
  type AvatarCapabilitiesV1,
  type AvatarSemanticEvent,
} from "@dounai/core";

class FakeAdapter implements AvatarAdapterV1 {
  readonly meta = { id: "fake", label: "Fake", version: "1" };
  readonly sent: AvatarSemanticEvent[] = [];
  connected = false;

  async connect(_config: AvatarAdapterConfig): Promise<AvatarCapabilitiesV1> {
    this.connected = true;
    return {
      contractVersion: 1,
      emotions: ["joy", "comfort"],
      actions: ["nod", "wave"],
      lipSync: "none",
      parameterOverride: false,
      modelSwitch: false,
      maxRateHz: 30,
    };
  }

  send(event: AvatarSemanticEvent): void {
    this.sent.push(event);
  }

  async health() {
    return { ok: this.connected };
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }
}

describe("avatar semantic contract", () => {
  it("语义事件不携带厂商字段", () => {
    const events: AvatarSemanticEvent[] = [
      { type: "state", state: "talking", at: 1 },
      { type: "emotion", emotion: "joy", intensity: 0.8, at: 2 },
      { type: "action", id: "wave", timing: "start", intensity: 1, at: 3 },
    ];
    for (const event of events) {
      const json = JSON.stringify(event);
      expect(json).not.toMatch(/modelFile|expId|lveUrl|\.mtn/i);
      expect(json).not.toMatch(/"motion"/);
      expect(json).not.toMatch(/"content"/);
    }
  });

  it("白名单是规范集与能力的交集", () => {
    expect(allowedActions({ actions: ["nod", "wave"] })).toEqual(["nod", "wave"]);
    expect(allowedActions({ actions: [] })).toEqual([]);
    expect(allowedActions({ actions: ["nod", "wave"] }, ["wave"])).toEqual(["wave"]);
  });

  it("内部音频电平 speech 不属于对外契约", () => {
    expect(isSemanticEvent({ type: "speech" })).toBe(false);
    expect(isSemanticEvent({ type: "action" })).toBe(true);
  });

  it("外部实现可以完整走生命周期", async () => {
    const adapter = new FakeAdapter();
    const caps = await adapter.connect({ driverId: "fake", config: { private: true } });
    expect(caps.contractVersion).toBe(1);
    adapter.send({ type: "action", id: "nod", timing: "start", intensity: 0.6, at: 1 });
    expect(adapter.sent).toHaveLength(1);
    expect(await adapter.health()).toEqual({ ok: true });
    await adapter.disconnect();
    expect(await adapter.health()).toEqual({ ok: false });
  });
});
