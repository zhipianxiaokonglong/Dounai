const TABLE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CODES = Array.from(TABLE, (char) => char.charCodeAt(0));

/**
 * 纯 base64 编码器。
 *
 * core 不依赖 DOM 的 `btoa` 也不依赖 Node 的 `Buffer`，这样同一份实现
 * 可以在 WebView、Node 和未来的 BFF 里运行。
 */
export function toBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";

  const out = new Uint8Array(4 * Math.ceil(bytes.length / 3));
  let offset = 0;

  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1];
    const c = bytes[index + 2];

    out[offset++] = CODES[a >> 2] ?? 0;
    out[offset++] = CODES[((a & 0x03) << 4) | ((b ?? 0) >> 4)] ?? 0;
    out[offset++] = b === undefined ? 61 : (CODES[((b & 0x0f) << 2) | ((c ?? 0) >> 6)] ?? 0);
    out[offset++] = c === undefined ? 61 : (CODES[c & 0x3f] ?? 0);
  }

  let text = "";
  const chunk = 0x2000;
  for (let index = 0; index < out.length; index += chunk) {
    text += String.fromCharCode(...out.subarray(index, Math.min(index + chunk, out.length)));
  }
  return text;
}
