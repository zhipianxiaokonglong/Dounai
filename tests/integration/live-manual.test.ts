/**
 * 真实全链路补充测试（需要三个上游已启动）。
 *
 * 覆盖常规集成测试没有覆盖的三条：
 *  1. 长文本（600+ 字）走完整 input → LLM → TTS，并真的能下载音频；
 *  2. MoodVoice 直接接收 intensity + prosody 锚点；
 *  3. 提示词目录加载后，失效 ID 返回 prompt_stale，且回退提交仍能成功。
 */

import { beforeAll, describe, expect, it } from "vitest";
import {
  InputAdapter,
  LLMAdapter,
  Orchestrator,
  OutputAdapter,
  resolveAudioUrl,
  type SpeechAnchor,
} from "@dounai/core";
import { pickAvailableModel } from "./helpers.js";

const ENDPOINTS = {
  input: process.env.DOUNAI_INPUT_URL ?? "http://127.0.0.1:8101",
  llm: process.env.DOUNAI_LLM_URL ?? "http://127.0.0.1:8102",
  output: process.env.DOUNAI_OUTPUT_URL ?? "http://127.0.0.1:8103",
};

const input = new InputAdapter(ENDPOINTS.input);
const llm = new LLMAdapter(ENDPOINTS.llm);
const output = new OutputAdapter(ENDPOINTS.output);

let model: string | null = null;
let live = { input: false, llm: false, output: false };

beforeAll(async () => {
  const [a, b, c] = await Promise.all([input.probe(), llm.probe(), output.probe()]);
  live = { input: a, llm: b, output: c };
  const picked = await pickAvailableModel(llm);
  model = picked.model;
}, 30_000);

const LONG_TEXT =
  "今天想认真说一说最近的状态。工作上的事情一件接一件，表面上都在推进，" +
  "但真正让我疲惫的不是任务本身，而是每件事都需要立刻给出一个确定的答案。" +
  "我发现自己越来越难在不确定里待着，总想马上把下一步安排好，好像只要停下来，" +
  "就会被某种看不见的东西追上。可越是这样，注意力越碎，晚上也很难真正放松。" +
  "我知道应该给自己留一点空白，但真正做到的时候又会觉得是在浪费时间。" +
  "也许我需要练习的不是更高效，而是允许一些事情暂时没有结论。" +
  "如果你是我，你会怎么在责任感和休息之间找到一个不那么用力的平衡？";

describe("真实全链路补充", () => {
  it("长文本走完整链路并产出可下载音频", async (ctx) => {
    if (!live.input || !live.llm || !live.output || !model) return ctx.skip();

    const snapshots: unknown[] = [];
    const orchestrator = new Orchestrator(
      { input, llm, output },
      { onSnapshot: (snapshot) => snapshots.push(snapshot) },
    );

    const snapshot = await orchestrator.submit(LONG_TEXT, { model });

    expect(snapshot.state).toBe("talking");
    expect(snapshot.text.length).toBeGreaterThan(50);
    expect(snapshot.emotion).toBeTruthy();
    expect(snapshot.audioRef).toBeTruthy();

    const url = resolveAudioUrl(ENDPOINTS.output, snapshot.audioRef);
    expect(url).toBeTruthy();
    const response = await fetch(url!);
    expect(response.ok).toBe(true);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(1000);
  }, 180_000);

  it("MoodVoice 接收 intensity 与段落 prosody 锚点", async (ctx) => {
    if (!live.output) return ctx.skip();

    const prosody: SpeechAnchor[] = [
      { paragraph: 0, emotion: "calm", intensity: 0.4 },
      { paragraph: 1, emotion: "comfort", intensity: 0.85 },
    ];
    const result = await output.synthesize({
      eventId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      content: "先说一件小事。\n\n再说一件让我安心的事。",
      emotion: "comfort",
      type: "text",
      intent: "reply",
      intensity: 0.8,
      prosody,
    });

    expect(["synthesized", "text_only", "text_fallback"]).toContain(result.status);
    expect(result.style).toHaveProperty("emotion");
    expect(result.text).toContain("先说一件小事");
    if (result.status === "synthesized") expect(result.audio_ref).toBeTruthy();
  }, 120_000);

  it("提示词失效返回 prompt_stale，回退提交仍成功", async (ctx) => {
    if (!live.input || !live.llm || !model) return ctx.skip();

    const orchestrator = new Orchestrator(
      { input, llm, output },
      { onSnapshot: () => undefined },
    );
    await orchestrator.refreshPromptProfiles();

    const stale = orchestrator.resolvePromptProfile("custom:definitely-gone");
    expect(stale.profile).toBeUndefined();
    expect(stale.notice?.code).toBe("prompt_stale");

    const snapshot = await orchestrator.submit("用一句话确认你在。", { model });
    expect(snapshot.text.length).toBeGreaterThan(0);
    expect(snapshot.state).toBe("talking");
  }, 120_000);
});
