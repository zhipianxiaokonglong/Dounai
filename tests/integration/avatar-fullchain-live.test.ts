/**
 * 全线场景：输入 → OmniNexus → MoodVoice → LVE 形象动作。
 *
 * 需要：
 *   input 8101 / OmniNexus 8102 / MoodVoice 8103 / Live2DViewerEX
 *   DOUNAI_LVE_URL（默认按 app_port 手填）
 *
 * 覆盖：文字、图像、语音、长文本；每一步都下载音频并把状态/情绪/动作发给 LVE。
 */

import { beforeAll, describe, expect, it } from "vitest";
import {
  InputAdapter,
  LLMAdapter,
  Orchestrator,
  OutputAdapter,
  resolveAudioUrl,
  type TurnSnapshot,
} from "@dounai/core";
import { LveOutput } from "../../apps/web/src/avatar/output/lve.js";
import { pickAvailableModel } from "./helpers.js";

const ENDPOINTS = {
  input: process.env.DOUNAI_INPUT_URL ?? "http://127.0.0.1:8101",
  llm: process.env.DOUNAI_LLM_URL ?? "http://127.0.0.1:8102",
  output: process.env.DOUNAI_OUTPUT_URL ?? "http://127.0.0.1:8103",
};
const LVE_URL = process.env.DOUNAI_LVE_URL ?? "ws://127.0.0.1:10086/api";
const LVE_MODEL =
  process.env.DOUNAI_LVE_MODEL ??
  "D:\\steam\\steamapps\\common\\Live2DViewerEX\\bin\\start\\haru\\haru.model.json";

const input = new InputAdapter(ENDPOINTS.input);
const llm = new LLMAdapter(ENDPOINTS.llm);
const output = new OutputAdapter(ENDPOINTS.output);
let model: string | null = null;

const EXPRESSIONS: Record<string, number> = {
  neutral: 0,
  joy: 1,
  excitement: 1,
  comfort: 0,
  tenderness: 0,
  calm: 0,
  sadness: 2,
  apology: 2,
  encouragement: 1,
  surprise: 4,
  frustration: 3,
  anger: 3,
};
const MOTIONS: Record<string, string> = {
  default: "idle",
  wakeup: "tap",
  thinking: "idle",
  talking: "tap",
  emotion: "tap",
  degraded: "idle",
};

function tinyPng(): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
    0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
    0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
    0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
    0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}

function makeOrchestrator(): Orchestrator {
  return new Orchestrator({ input, llm, output }, { onSnapshot: () => undefined });
}

async function connectLve(): Promise<LveOutput | null> {
  const lve = new LveOutput();
  try {
    await lve.connect({
      driverId: "lve",
      options: {
        url: LVE_URL,
        modelFile: LVE_MODEL,
        modelIndex: 0,
        expressionMap: EXPRESSIONS,
        stateMotions: MOTIONS,
        connectTimeoutMs: 3_000,
      },
    });
    return lve;
  } catch {
    return null;
  }
}

async function assertAudio(snapshot: TurnSnapshot): Promise<void> {
  expect(
    snapshot.audioRef,
    snapshot.notice ? JSON.stringify(snapshot.notice) : "no notice",
  ).toBeTruthy();
  const url = resolveAudioUrl(ENDPOINTS.output, snapshot.audioRef);
  expect(url).toBeTruthy();
  const response = await fetch(url!);
  expect(response.ok).toBe(true);
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect(bytes.byteLength).toBeGreaterThan(1000);
  const isWav = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
  const isMp3 = bytes[0] === 0xff;
  expect(isWav || isMp3).toBe(true);
}

function sendToLve(lve: LveOutput, snapshot: TurnSnapshot): void {
  lve.send({ type: "state", state: "talking", at: Date.now() });
  lve.send({
    type: "emotion",
    emotion: snapshot.emotion,
    intensity: snapshot.intensity ?? 1,
    at: Date.now(),
  });
  lve.send({ type: "motion", name: "tap" });
  lve.send({
    type: "speech",
    level: 0.6,
    audioTime: 0.2,
  });
  lve.send({ type: "state", state: "default", at: Date.now() });
}

beforeAll(async () => {
  const picked = await pickAvailableModel(llm);
  model = picked.model;
}, 30_000);

describe("全线：输入 → LLM → TTS → LVE", () => {
  it("文字：音频可下载，LVE 收到状态/情绪/动作", async (ctx) => {
    if (!model) return ctx.skip();
    const lve = await connectLve();
    if (!lve) return ctx.skip();

    const orchestrator = makeOrchestrator();
    const snapshot = await orchestrator.submit("今天有点累，想找人说说话。", { model });

    expect(snapshot.text.length).toBeGreaterThan(0);
    expect(snapshot.emotion).toBeTruthy();
    await assertAudio(snapshot);
    sendToLve(lve, snapshot);
    expect((await lve.health()).ok).toBe(true);
    await lve.disconnect();
  }, 120_000);

  it("图像：PNG → input → LLM → TTS → LVE", async (ctx) => {
    if (!model) return ctx.skip();
    const lve = await connectLve();
    if (!lve) return ctx.skip();

    const orchestrator = makeOrchestrator();
    const snapshot = await orchestrator.submit(
      {
        kind: "image",
        bytes: tinyPng(),
        filename: "probe.png",
        mime: "image/png",
        caption: "这张图里有什么颜色？",
        modelSupportsImage: true,
      },
      { model },
    );

    expect(snapshot.text.length).toBeGreaterThan(0);
    await assertAudio(snapshot);
    sendToLve(lve, snapshot);
    expect((await lve.health()).ok).toBe(true);
    await lve.disconnect();
  }, 180_000);

  it("语音：TTS 生成语音 → input ASR → LLM → TTS → LVE", async (ctx) => {
    if (!model) return ctx.skip();

    // 先让 MoodVoice 生成一段真实语音，作为输入层的音频源。
    const seed = await output.synthesize({
      eventId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      content: "请用一句话介绍你自己。",
      emotion: "neutral",
      type: "text",
      intent: "reply",
    });
    if (seed.status !== "synthesized" || !seed.audio_ref) return ctx.skip();
    const seedUrl = resolveAudioUrl(ENDPOINTS.output, seed.audio_ref)!;
    const response = await fetch(seedUrl);
    if (!response.ok) return ctx.skip();
    const wav = new Uint8Array(await response.arrayBuffer());

    const lve = await connectLve();
    if (!lve) return ctx.skip();

    const orchestrator = makeOrchestrator();
    const snapshot = await orchestrator.submit(
      { kind: "audio", bytes: wav, filename: "seed.wav", mime: "audio/wav" },
      { model },
    );

    expect(snapshot.text.length).toBeGreaterThan(0);
    await assertAudio(snapshot);
    sendToLve(lve, snapshot);
    expect((await lve.health()).ok).toBe(true);
    await lve.disconnect();
  }, 180_000);

  it("长文本：完整链路 + 音频 + LVE", async (ctx) => {
    if (!model) return ctx.skip();
    const lve = await connectLve();
    if (!lve) return ctx.skip();

    const text =
      "今天想认真说一说最近的状态。工作上的事情一件接一件，表面上都在推进，" +
      "但真正让我疲惫的不是任务本身，而是每件事都需要立刻给出一个确定的答案。" +
      "我发现自己越来越难在不确定里待着，总想马上把下一步安排好，好像只要停下来，" +
      "就会被某种看不见的东西追上。可越是这样，注意力越碎，晚上也很难真正放松。" +
      "我知道应该给自己留一点空白，但真正做到的时候又会觉得是在浪费时间。" +
      "也许我需要练习的不是更高效，而是允许一些事情暂时没有结论。" +
      "如果你是我，你会怎么在责任感和休息之间找到一个不那么用力的平衡？";

    const orchestrator = makeOrchestrator();
    let snapshot = await orchestrator.submit(text, { model });
    // 长文本 TTS 偶尔遇到厂商限流/超时；重试一次，避免把临时故障当成链路失败。
    if (!snapshot.audioRef) snapshot = await orchestrator.submit(text, { model });

    expect(snapshot.text.length).toBeGreaterThan(50);
    await assertAudio(snapshot);
    sendToLve(lve, snapshot);
    expect((await lve.health()).ok).toBe(true);
    await lve.disconnect();
  }, 240_000);
});
