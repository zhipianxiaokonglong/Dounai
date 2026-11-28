/** 设置页的 JSON 配置解析；纯函数，便于单测。 */

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function parseJsonObject<T>(text: string): ParseResult<T> {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: {} as T };
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, error: "必须是 JSON 对象" };
    }
    return { ok: true, value: value as T };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseStringArray(text: string): ParseResult<string[]> {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: [] };
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      return { ok: false, error: "必须是字符串数组" };
    }
    return { ok: true, value: value as string[] };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
