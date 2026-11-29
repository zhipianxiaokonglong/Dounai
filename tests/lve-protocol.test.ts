import { describe, expect, it, vi } from "vitest";
import { LveOutput, type LveSocket } from "../apps/web/src/avatar/output/lve.js";

class FakeLveSocket implements LveSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", {});
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  parsed(): Array<{ msg: number; msgId: number; data?: unknown }> {
    return this.sent.map((item) => JSON.parse(item));
  }
}

async function connect(socket: FakeLveSocket, options: Record<string, unknown> = {}) {
  const output = new LveOutput();
  const pending = output.connect({
    driverId: "lve",
    options: {
      socketFactory: () => socket,
      connectTimeoutMs: 1000,
      modelFile: "D:\\models\\haru.model.json",
      ...options,
    },
  });
  socket.open();
  const capabilities = await pending;
  return { output, capabilities };
}

describe("LveOutput", () => {
  it("连接成功后按 ExAPI 结构发送 SetModel", async () => {
    const socket = new FakeLveSocket();
    const { capabilities } = await connect(socket);

    expect(capabilities.lipSync).toBe("none");
    expect(capabilities.modelSwitch).toBe(true);
    expect(socket.parsed()[0]).toEqual({
      msg: 13000,
      msgId: 1,
      data: { id: 0, file: "D:\\models\\haru.model.json" },
    });
  });

  it("情绪映射为 SetExpression，清空为 ClearExpression", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, { expressionMap: { joy: 0 } });

    output.send({ type: "emotion", emotion: "joy", intensity: 1, at: 1 });
    output.send({ type: "emotion", emotion: null, intensity: 0, at: 2 });

    const messages = socket.parsed();
    expect(messages[1]).toEqual({ msg: 13300, msgId: 2, data: { id: 0, expId: 0 } });
    expect(messages[2]).toEqual({ msg: 13302, msgId: 3, data: 0 });
  });

  it("状态映射为 StartMotion，模型事件映射为 SetModel", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      stateMotions: { thinking: "idle" },
    });

    output.send({ type: "state", state: "thinking", at: 1 });
    output.send({ type: "model", modelId: "D:\\models\\other.model.json" });

    const messages = socket.parsed();
    expect(messages[1]).toEqual({ msg: 13302, msgId: 2, data: 0 });
    expect(messages[2]).toEqual({
      msg: 13200,
      msgId: 3,
      data: { id: 0, type: 0, mtn: "idle" },
    });
    expect(messages[3]).toEqual({
      msg: 13000,
      msgId: 4,
      data: { id: 0, file: "D:\\models\\other.model.json" },
    });
  });

  it("语义动作按 start/end 映射为 StartMotion", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      actionMotions: { wave: "tap:haru_m_01.mtn", nod: "idle" },
    });

    output.send({ type: "state", state: "talking", at: 1 });
    output.send({
      type: "action",
      id: "wave",
      timing: "start",
      intensity: 1,
      at: 2,
    });
    output.send({
      type: "action",
      id: "nod",
      timing: "end",
      intensity: 1,
      at: 3,
    });
    const beforeEnd = socket.parsed().filter((m) => m.msg === 13200);
    expect(beforeEnd).toHaveLength(1);
    expect(beforeEnd[0]?.data).toEqual({
      id: 0,
      type: 0,
      mtn: "tap:haru_m_01.mtn",
    });

    output.send({ type: "state", state: "default", at: 4 });
    const motions = socket.parsed().filter((m) => m.msg === 13200);
    expect(motions.map((m) => (m.data as { mtn: string }).mtn)).toEqual([
      "tap:haru_m_01.mtn",
      "idle",
    ]);
    await output.disconnect();
  });

  it("talking 已结束时到达的 at=end 直接播放", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      actionMotions: { nod: "tap:custom.mtn" },
    });
    output.send({ type: "state", state: "default", at: 1 });
    output.send({ type: "action", id: "nod", timing: "end", intensity: 1, at: 2 });
    const motions = socket
      .parsed()
      .filter((m) => m.msg === 13200)
      .map((m) => (m.data as { mtn: string }).mtn);
    expect(motions.at(-1)).toBe("tap:custom.mtn");
    await output.disconnect();
  });

  it("audioPlayback=lve 时声明 adapter 能力与 vendor 口型", async () => {
    const socket = new FakeLveSocket();
    const { output, capabilities } = await connect(socket, { audioPlayback: "lve" });
    expect(capabilities.audioPlayback).toBe("adapter");
    expect(capabilities.lipSync).toBe("vendor");
    await output.disconnect();
  });

  it("LVE 播放模式不启动 talking 动作，避免覆盖 lip_sync", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      audioPlayback: "lve",
      stateMotions: { talking: "tap" },
    });
    output.send({ type: "state", state: "talking", at: 1 });
    expect(socket.parsed().filter((m) => m.msg === 13200)).toHaveLength(0);
    await output.disconnect();
  });

  it("playSpeech/stopSpeech 发送 13500/13501", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {});
    const playing = await output.playSpeech({
      path: "C:\\temp\\tts.wav",
      durationMs: 1000,
      volume: 0.8,
    });
    expect(playing).toBe(true);
    const play = socket.parsed().find((m) => m.msg === 13500);
    expect(play?.data).toMatchObject({
      channel: 0,
      loop: false,
      type: 0,
      sound: "C:\\temp\\tts.wav",
      volume: 0.8,
    });
    await output.stopSpeech();
    expect(socket.parsed().some((m) => m.msg === 13501)).toBe(true);
    await output.disconnect();
  });

  it("未配置的语义动作被忽略", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, { actionMotions: { nod: "idle" } });
    output.send({ type: "action", id: "wave", timing: "start", intensity: 1, at: 1 });
    expect(socket.parsed().filter((m) => m.msg === 13200)).toHaveLength(0);
    await output.disconnect();
  });

  it("useCurrentModel 时不发送 SetModel", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, { useCurrentModel: true });
    expect(socket.parsed().filter((m) => m.msg === 13000)).toHaveLength(0);
    await output.disconnect();
  });

  it("能力只包含已校准的动作与情绪", async () => {
    const socket = new FakeLveSocket();
    const { output, capabilities } = await connect(socket, {
      actionMotions: { nod: "tap" },
      expressionMap: { joy: 1 },
    });
    expect(capabilities.contractVersion).toBe(1);
    expect(capabilities.actions).toEqual(["nod"]);
    expect(capabilities.emotions).toEqual(["joy"]);
    await output.disconnect();
  });

  it("profile 会应用动作、表情和表情文件顺序", async () => {
    const socket = new FakeLveSocket();
    const { output, capabilities } = await connect(socket, {
      modelFile: "a.model.json",
      activeProfileId: "a",
      profiles: {
        a: {
          id: "a",
          label: "A",
          source: "local",
          modelFile: "a.model.json",
          actionMotions: { nod: "tap" },
          expressionMap: { joy: "f02.exp.json" },
          expressionFiles: ["f01.exp.json", "f02.exp.json"],
          stateMotions: { talking: "tap" },
          talkingMotions: ["tap", "idle"],
          updatedAt: 1,
        },
      },
    });
    expect(capabilities.actions).toEqual(["nod"]);
    expect(capabilities.emotions).toEqual(["joy"]);
    await output.disconnect();
  });

  it("current profile 不发送 SetModel", async () => {
    const socket = new FakeLveSocket();
    const { output, capabilities } = await connect(socket, {
      activeProfileId: "manual",
      profiles: {
        manual: {
          id: "manual",
          label: "工坊",
          source: "current",
          actionMotions: {},
          expressionMap: {},
          expressionFiles: [],
          stateMotions: { talking: "tap" },
          talkingMotions: ["tap", "idle"],
          updatedAt: 1,
        },
      },
    });
    expect(capabilities.modelSwitch).toBe(false);
    expect(socket.parsed().filter((message) => message.msg === 13000)).toHaveLength(0);
    await output.disconnect();
  });

  it("连接关闭后 health 为 false", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket);
    expect((await output.health()).ok).toBe(true);
    socket.close();
    expect((await output.health()).ok).toBe(false);
  });

  it("talking 期间按间隔持续触发动作，离开后停止", async () => {
    vi.useFakeTimers();
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      stateMotions: { talking: "tap", default: "idle" },
      talkingMotions: ["tap", "idle"],
      talkingIntervalMs: 4_000,
    });

    output.send({ type: "state", state: "talking", at: 1 });
    await vi.advanceTimersByTimeAsync(4_100);
    await vi.advanceTimersByTimeAsync(4_100);
    const talkingMotions = socket.parsed().filter((m) => m.msg === 13200);
    expect(talkingMotions.length).toBeGreaterThanOrEqual(3);

    output.send({ type: "state", state: "default", at: 2 });
    const afterDefault = socket.parsed().filter((m) => m.msg === 13200).length;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(socket.parsed().filter((m) => m.msg === 13200).length).toBe(afterDefault);
    expect(socket.parsed().some((m) => m.msg === 13302)).toBe(true);
    await output.disconnect();
    vi.useRealTimers();
  });

  it("重复进入 talking 不会叠加定时器", async () => {
    vi.useFakeTimers();
    const socket = new FakeLveSocket();
    const { output } = await connect(socket, {
      stateMotions: { talking: "tap" },
      talkingMotions: ["tap"],
      talkingIntervalMs: 4_000,
    });

    output.send({ type: "state", state: "talking", at: 1 });
    output.send({ type: "state", state: "talking", at: 2 });
    await vi.advanceTimersByTimeAsync(8_100);
    const motions = socket.parsed().filter((m) => m.msg === 13200);
    // 两次 talking 各触发一次即时动作，8.1s 内定时器再触发两次；
    // 如果没有去重，会多出两组定时器（6 次）。
    expect(motions.length).toBeLessThanOrEqual(4);
    await output.disconnect();
    vi.useRealTimers();
  });
});
