import { describe, expect, it } from "vitest";
import { rmsLevel } from "../apps/web/src/audio/envelope.js";

describe("rmsLevel", () => {
  it("静音为 0", () => {
    expect(rmsLevel(new Uint8Array(256).fill(128))).toBe(0);
  });

  it("满幅方波归一化为 1", () => {
    const data = new Uint8Array(256);
    for (let i = 0; i < data.length; i += 1) data[i] = i % 2 === 0 ? 0 : 255;
    expect(rmsLevel(data)).toBe(1);
  });

  it("小信号不会超过 1", () => {
    const data = new Uint8Array(256).fill(140);
    const level = rmsLevel(data, 100);
    expect(level).toBeLessThanOrEqual(1);
    expect(level).toBeGreaterThan(0);
  });

  it("空数组为 0", () => {
    expect(rmsLevel(new Uint8Array(0))).toBe(0);
  });
});
