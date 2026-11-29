import { describe, expect, it } from "vitest";
import { AVATAR_ACTIONS, AVATAR_EMOTIONS } from "@dounai/core";

describe("avatar action catalog", () => {
  it("冻结 12 个情绪与 9 个动作", () => {
    expect(AVATAR_EMOTIONS).toHaveLength(12);
    expect(AVATAR_ACTIONS).toHaveLength(9);
    expect(AVATAR_ACTIONS).toEqual([
      "comfort",
      "encourage",
      "nod",
      "wave",
      "shy",
      "think",
      "laugh",
      "surprise",
      "apology",
    ]);
  });

  it("情绪与动作都没有重复", () => {
    expect(new Set(AVATAR_EMOTIONS).size).toBe(AVATAR_EMOTIONS.length);
    expect(new Set(AVATAR_ACTIONS).size).toBe(AVATAR_ACTIONS.length);
  });
});
