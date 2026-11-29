/**
 * 下载 Live2D Cubism Core 运行时到 apps/web/public/vendor/。
 *
 * 为什么不直接提交这个文件：Cubism Core 受 Live2D 专有许可约束，
 * 源码仓库不内置二进制；使用方在本地/构建机执行一次本脚本即可。
 * 已存在时跳过（除非 --force）。
 *
 * 用法：npm run setup:l2d [-- --force]
 */

import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { get as httpGet } from "node:https";

const CORE_URL =
  process.env.CUBISM_CORE_URL ??
  "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js";

const OUT = fileURLToPath(
  new URL("../apps/web/public/vendor/live2dcubismcore.min.js", import.meta.url),
);

const force = process.argv.includes("--force");

if (!force && existsSync(OUT) && statSync(OUT).size > 0) {
  console.log(`[setup-l2d-core] 已存在，跳过：${OUT}`);
  process.exit(0);
}

mkdirSync(dirname(OUT), { recursive: true });

function fetch(url, redirects = 3) {
  return new Promise((resolveRequest, reject) => {
    httpGet(url, { headers: { "User-Agent": "dounai-setup" } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        const location = response.headers.location;
        response.resume();
        if (!location || redirects <= 0) {
          reject(new Error(`重定向失败：${response.statusCode}`));
          return;
        }
        resolveRequest(fetch(new URL(location, url).toString(), redirects - 1));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`下载失败：HTTP ${response.statusCode}`));
        return;
      }
      resolveRequest(response);
    }).on("error", reject);
  });
}

const response = await fetch(CORE_URL);
const file = createWriteStream(OUT);
response.pipe(file);

await new Promise((resolvePipe, reject) => {
  file.on("finish", resolvePipe);
  file.on("error", reject);
  response.on("error", reject);
});

const size = statSync(OUT).size;
if (size < 10_000) {
  console.error(`[setup-l2d-core] 文件过小（${size} 字节），可能下载不完整：${OUT}`);
  process.exit(1);
}
console.log(`[setup-l2d-core] 完成：${OUT}（${size} 字节）`);
console.log("[setup-l2d-core] 注意：Cubism Core 受 Live2D 专有许可约束，分发时请遵守其许可条款。");
