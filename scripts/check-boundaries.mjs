/**
 * 依赖边界检查。
 *
 * 目标（见 docs/architecture.md §2）：
 *   1. core 不得反向依赖 UI / 宿主代码；
 *   2. core 不得直接依赖 DOM、Tauri 或 Node 专属 API；
 *   3. UI 只能通过 `@dounai/core` 公共入口使用 core，不得深链到 packages/core/src。
 *
 * 这是一个轻量静态检查，不替代类型检查，只负责守住包边界。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE = join(ROOT, "packages/core/src");
const UI = join(ROOT, "apps/web/src");

const failures = [];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
}

function importsOf(file) {
  const text = readFileSync(file, "utf8");
  const specs = [];
  const re = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;
  let match;
  while ((match = re.exec(text))) specs.push(match[1]);
  return specs;
}

const forbiddenGlobals = [
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "__TAURI__",
  "btoa",
  "atob",
];

for (const file of walk(CORE)) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  for (const spec of importsOf(file)) {
    if (spec.includes("/src/ui") || spec.startsWith("../ui") || spec.includes("/src/avatar")) {
      failures.push(`${rel}: core 不得依赖 UI 代码（${spec}）`);
    }
    if (spec.includes("tauri") || spec.includes("vite") || spec.includes("vitest")) {
      failures.push(`${rel}: core 不得依赖宿主/构建工具（${spec}）`);
    }
  }

  const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const name of forbiddenGlobals) {
    const re = new RegExp(`\\b${name.replace(/[$]/g, "\\$")}\\b`);
    if (re.test(text)) failures.push(`${rel}: core 不得直接使用全局 ${name}`);
  }
}

for (const file of walk(UI)) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  for (const spec of importsOf(file)) {
    if (spec.includes("packages/core/src") || spec.startsWith("../packages/core")) {
      failures.push(`${rel}: UI 必须通过 @dounai/core 使用 core，不得深链（${spec}）`);
    }
  }
}

if (failures.length > 0) {
  console.error("依赖边界检查失败：");
  for (const item of failures) console.error(`  - ${item}`);
  process.exit(1);
}

console.log("依赖边界检查通过：core 与 UI 无反向依赖。");
