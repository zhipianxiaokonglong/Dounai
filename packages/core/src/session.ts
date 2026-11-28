/**
 * 会话标识生成。
 *
 * 模型层的 `InboundEvent.session_id` 是 `uuid.UUID`，非 UUID 会直接 422；
 * 输入层与语音层不限格式，但为了让一个 ID 三层通用，统一生成 UUID v4。
 *
 * 放在 core 的原因：这是领域约束，不是 UI 规则。UI 只负责持久化。
 */
export function createSessionId(): string {
  const maybe = globalThis.crypto?.randomUUID;
  if (typeof maybe === "function") return maybe.call(globalThis.crypto);

  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 判断字符串是否为标准 UUID（会话持久化时用于过滤脏数据）。 */
export function isSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
