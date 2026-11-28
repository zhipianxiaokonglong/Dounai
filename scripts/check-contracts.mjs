/**
 * 跨仓库情绪枚举校验（F-04）。
 *
 * 以 Dounai 契约为基准，读取本地 OmniNexus / MoodVoice 的枚举。
 * 任一仓库不存在时跳过（CI/单仓库检出也能通过），存在则必须一致。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PROGRAM = dirname(ROOT);

const DOUNAI = join(ROOT, "packages/core/src/contracts/index.ts");
const OMNI = join(PROGRAM, "OmniNexus/src/omninexus/core/emotions.py");
const MOOD = join(PROGRAM, "output/config/emotion_styles.yaml");

const failures = [];

function labelsFromDounai(file) {
  const text = readFileSync(file, "utf8");
  const block = text.match(/export type Emotion =([\s\S]*?);/);
  if (!block) throw new Error("找不到 Emotion 类型");
  return [...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
}

function labelsFromOmni(file) {
  const text = readFileSync(file, "utf8");
  const block = text.match(/PUBLIC_EMOTION_LABELS[^=]*=\s*\(([\s\S]*?)\)/);
  if (!block) throw new Error("找不到 PUBLIC_EMOTION_LABELS");
  return [...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
}

function labelsFromMood(file) {
  const text = readFileSync(file, "utf8");
  const start = text.search(/^emotions:\s*$/m);
  if (start < 0) throw new Error("找不到 emotions:");
  const rest = text.slice(start + "emotions:".length);
  const end = rest.search(/^\S/m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^ {2}([a-z_]+):\s*$/gm)].map((m) => m[1]).sort();
}

if (!existsSync(DOUNAI)) {
  console.error("找不到 Dounai 契约：", DOUNAI);
  process.exit(1);
}

const expected = labelsFromDounai(DOUNAI);
const sources = [
  ["OmniNexus", OMNI, labelsFromOmni],
  ["MoodVoice", MOOD, labelsFromMood],
];

for (const [name, file, parse] of sources) {
  if (!existsSync(file)) {
    console.warn(`跳过 ${name}：文件不存在（${file}）`);
    continue;
  }
  const actual = parse(file);
  const missing = expected.filter((label) => !actual.includes(label));
  const extra = actual.filter((label) => !expected.includes(label));
  if (missing.length || extra.length) {
    failures.push(
      `${name} 与 Dounai 不一致：缺少 [${missing.join(", ")}]，多出 [${extra.join(", ")}]`,
    );
  } else {
    console.log(`${name} OK：${actual.length} 类`);
  }
}

if (failures.length > 0) {
  console.error("契约漂移：");
  for (const item of failures) console.error("  - " + item);
  process.exit(1);
}

console.log(`契约检查通过：${expected.length} 类情绪一致。`);
