/** 透明区域点击穿透：掩码打包与膨胀必须在纯数据上可验证。 */

import { describe, expect, it } from "vitest";
import { alphaToOpaque, dilateOpaque, packOpaque } from "../apps/web/src/ui/click-mask.js";

describe("alphaToOpaque", () => {
  it("阈值以下算透明，以上算不透明", () => {
    const data = new Uint8ClampedArray([
      0, 0, 0, 0,
      0, 0, 0, 23,
      0, 0, 0, 24,
      0, 0, 0, 255,
    ]);
    expect(Array.from(alphaToOpaque(data, 24))).toEqual([0, 0, 1, 1]);
  });
});

describe("dilateOpaque", () => {
  it("向四邻扩张一格且不越界", () => {
    // 3x3，中心不透明 → 除四角外全部不透明。
    const opaque = new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0, 0]);
    const result = dilateOpaque(opaque, 3, 3);
    expect(Array.from(result)).toEqual([0, 1, 0, 1, 1, 1, 0, 1, 0]);
  });

  it("不修改入参", () => {
    const opaque = new Uint8Array([0, 1, 0]);
    dilateOpaque(opaque, 3, 1);
    expect(Array.from(opaque)).toEqual([0, 1, 0]);
  });
});

describe("packOpaque", () => {
  it("低位在前逐格打包", () => {
    // 10 格：bit0 与 bit1 置位，跨字节边界。
    const opaque = new Uint8Array(10);
    opaque[0] = 1;
    opaque[8] = 1;
    const packed = packOpaque(opaque);
    expect(packed.length).toBe(2);
    expect(packed[0]).toBe(0b0000_0001);
    expect(packed[1]).toBe(0b0000_0001);
  });

  it("空掩码打包成零字节", () => {
    expect(packOpaque(new Uint8Array(0)).length).toBe(0);
  });
});
