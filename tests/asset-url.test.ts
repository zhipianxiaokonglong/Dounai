/** asset URL 构造：路径分隔符必须是字面 "/"，否则模型内相对资源解析会丢目录。 */

import { describe, expect, it } from "vitest";
import { buildAssetUrl, normalizeAssetPath } from "../apps/web/src/asset-url.js";

const convert = (p: string) => `http://asset.localhost/${encodeURIComponent(p)}`;

describe("normalizeAssetPath", () => {
  it("把反斜杠统一为正斜杠", () => {
    expect(normalizeAssetPath("C:\\models\\haru\\haru.model3.json")).toBe(
      "C:/models/haru/haru.model3.json",
    );
  });

  it("保留已是正斜杠的路径", () => {
    expect(normalizeAssetPath("C:/models/haru")).toBe("C:/models/haru");
  });
});

describe("buildAssetUrl", () => {
  it("无 Tauri 桥时返回归一化路径", () => {
    expect(buildAssetUrl("C:\\models\\haru")).toBe("C:/models/haru");
  });

  it("逐段编码并保留字面路径分隔符", () => {
    const url = buildAssetUrl(
      "C:\\models\\01大肥鱼\\大肥鱼-B站\\大肥鱼.model3.json",
      convert,
    );
    expect(url).toBe(
      "http://asset.localhost/C%3A/models/01%E5%A4%A7%E8%82%A5%E9%B1%BC/" +
        "%E5%A4%A7%E8%82%A5%E9%B1%BC-B%E7%AB%99/%E5%A4%A7%E8%82%A5%E9%B1%BC.model3.json",
    );
    expect(url).not.toContain("%2F");
    expect(url).not.toContain("%5C");
  });

  it("相对资源解析保留完整目录", () => {
    const url = buildAssetUrl("C:\\models\\haru\\haru.model3.json", convert);
    const base = new URL(url);
    const moc = new URL("haru.moc3", base).href;
    expect(moc).toBe("http://asset.localhost/C%3A/models/haru/haru.moc3");

    const tex = new URL("textures/haru.png", base).href;
    expect(tex).toBe("http://asset.localhost/C%3A/models/haru/textures/haru.png");
  });

  it("中文子目录的相对解析同样保留目录", () => {
    const url = buildAssetUrl("C:\\models\\01大肥鱼\\大肥鱼-B站\\大肥鱼.model3.json", convert);
    const moc = new URL("大肥鱼.moc3", url).href;
    expect(moc).toContain("/01%E5%A4%A7%E8%82%A5%E9%B1%BC/%E5%A4%A7%E8%82%A5%E9%B1%BC-B%E7%AB%99/");
    expect(moc).not.toBe("http://asset.localhost/%E5%A4%A7%E8%82%A5%E9%B1%BC.moc3");
  });

  it("探针返回值无协议时退化为归一化路径", () => {
    expect(buildAssetUrl("C:\\models\\a", () => "asset-probe-no-scheme")).toBe("C:/models/a");
  });
});
