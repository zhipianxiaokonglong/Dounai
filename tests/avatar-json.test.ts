import { describe, expect, it } from "vitest";
import { parseJsonObject, parseStringArray } from "../apps/web/src/ui/avatar-json.js";

describe("avatar JSON 配置解析", () => {
  it("空对象/空数组有安全默认值", () => {
    expect(parseJsonObject("")).toEqual({ ok: true, value: {} });
    expect(parseStringArray("")).toEqual({ ok: true, value: [] });
  });

  it("合法对象与字符串数组", () => {
    expect(parseJsonObject('{"joy":1}')).toEqual({ ok: true, value: { joy: 1 } });
    expect(parseStringArray('["tap","idle"]')).toEqual({
      ok: true,
      value: ["tap", "idle"],
    });
  });

  it("数组不能当对象，对象不能当数组", () => {
    expect(parseJsonObject("[1,2]").ok).toBe(false);
    expect(parseStringArray('{"tap":1}').ok).toBe(false);
    expect(parseStringArray("[1,2]").ok).toBe(false);
  });

  it("非法 JSON 返回错误而不是抛异常", () => {
    const result = parseJsonObject("{bad");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });
});
