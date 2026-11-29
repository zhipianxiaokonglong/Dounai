import { describe, expect, it } from "vitest";
import {
  AVATAR_DRIVERS,
  createAvatarDriver,
  getAvatarDriver,
} from "../apps/web/src/avatar/drivers.js";

describe("Avatar driver registry", () => {
  it("包含 logo / webl2d / lve", () => {
    expect(AVATAR_DRIVERS.map((driver) => driver.id)).toEqual(["logo", "webl2d", "lve"]);
  });

  it("logo 返回 null，由 DomAvatarOutput 承担", () => {
    expect(createAvatarDriver("logo")).toBeNull();
  });

  it("lve 创建 LveOutput", () => {
    expect(createAvatarDriver("lve")?.meta.id).toBe("lve");
  });

  it("webl2d 创建 Webl2dOutput，internal（非 external）", () => {
    const output = createAvatarDriver("webl2d");
    expect(output?.meta.id).toBe("webl2d");
    expect(output?.external).toBe(false);
  });

  it("未知 driver 返回 null", () => {
    expect(getAvatarDriver("vts")).toBeNull();
    expect(createAvatarDriver("vts")).toBeNull();
  });
});
