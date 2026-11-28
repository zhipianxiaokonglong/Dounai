import { describe, expect, it } from "vitest";
import {
  AVATAR_DRIVERS,
  createAvatarDriver,
  getAvatarDriver,
} from "../apps/web/src/avatar/drivers.js";

describe("Avatar driver registry", () => {
  it("包含 logo 与 lve", () => {
    expect(AVATAR_DRIVERS.map((driver) => driver.id)).toEqual(["logo", "lve"]);
  });

  it("logo 返回 null，由 DomAvatarOutput 承担", () => {
    expect(createAvatarDriver("logo")).toBeNull();
  });

  it("lve 创建 LveOutput", () => {
    expect(createAvatarDriver("lve")?.meta.id).toBe("lve");
  });

  it("未知 driver 返回 null", () => {
    expect(getAvatarDriver("vts")).toBeNull();
    expect(createAvatarDriver("vts")).toBeNull();
  });
});
