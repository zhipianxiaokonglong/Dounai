/**
 * 本地文件路径 → WebView 可加载的 asset URL。
 *
 * 关键：路径分隔符必须是字面 `/`，不能是 `%2F`。
 *
 * `convertFileSrc` 用 `encodeURIComponent` 把整条路径编码，`/` 变成 `%2F`。
 * 直接用它加载 model3.json 没问题（一次 fetch），但 pixi-live2d-display 会用
 * `new URL(相对路径, 模型URL)` 解析模型内的 Moc / Textures / Physics。浏览器把
 * `%2F` 当普通字符，相对解析时整条路径被当作文件名，目录全部丢失，资源落到
 * asset 根路径并被 scope 判 403，表现为 `Network error.`。
 *
 * 因此这里按段编码：每段 `encodeURIComponent`，段间用字面 `/` 连接。
 * 盘符 `C:` 编码为 `C%3A`，Tauri 解码后仍是合法 Windows 路径。
 */

/** 把 Windows 反斜杠与正斜杠统一成正斜杠。 */
export function normalizeAssetPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * 构造可被相对 URL 正确解析的 asset URL。
 *
 * @param path 本地绝对路径，Windows 反斜杠或正斜杠均可。
 * @param convertFileSrc Tauri 的 `core.convertFileSrc`，用于取 asset 协议前缀。
 *   缺省时返回归一化后的路径本身（纯浏览器预览）。
 */
export function buildAssetUrl(
  path: string,
  convertFileSrc?: (path: string) => string,
): string {
  const normalized = normalizeAssetPath(path);
  if (!convertFileSrc) return normalized;

  // 借一个探针路径取协议前缀（如 http://asset.localhost/）。
  // 探针用固定串，避免受真实路径里的特殊字符影响。
  const probe = convertFileSrc("dounai-asset-probe");
  const schemeEnd = probe.indexOf("://");
  if (schemeEnd < 0) return normalized;
  const hostEnd = probe.indexOf("/", schemeEnd + 3);
  if (hostEnd < 0) return normalized;
  const prefix = probe.slice(0, hostEnd + 1);

  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return prefix + encoded.replace(/^\/+/, "");
}
