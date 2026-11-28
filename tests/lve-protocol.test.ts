import { describe, expect, it } from "vitest";
import { LveOutput, type LveSocket } from "../apps/web/src/avatar/output/lve.js";

class FakeLveSocket implements LveSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(readonly url: string) {}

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

  parsed(): Array<{ msg: number; data: Record<string, unknown> }> {
    return this.sent.map((item) => JSON.parse(item));
  }
}

async function connect(socket: FakeLveSocket, options: Record<string, unknown> = {}) {
  const output = new LveOutput();
  const pending = output.connect({
    driverId: "lve",
    modelId: "model-1",
    options: { socketFactory: () => socket, connectTimeoutMs: 1000, ...options },
  });
  socket.open();
  const capabilities = await pending;
  return { output, capabilities };
}

describe("LveOutput", () => {
  it("连接成功后发送 SetModel", async () => {
    const socket = new FakeLveSocket("ws://127.0.0.1:10086/app0");
    const { capabilities } = await connect(socket);

    expect(capabilities.lipSync).toBe("none");
    expect(capabilities.modelSwitch).toBe(true);
    expect(socket.parsed()[0]).toEqual({ msg: 13000, data: { id: "model-1" } });
  });

  it("情绪映射为 SetExpression，清空为 ClearExpression", async () => {
    const socket = new FakeLveSocket("ws://x");
    const { output } = await connect(socket, {
      expressionMap: { joy: "exp_joy" },
    });

    output.send({ type: "emotion", emotion: "joy", intensity: 1, at: 1 });
    output.send({ type: "emotion", emotion: null, intensity: 0, at: 2 });

    const messages = socket.parsed();
    expect(messages[1]).toEqual({ msg: 13300, data: { id: "model-1", expId: "exp_joy" } });
    expect(messages[2]).toEqual({ msg: 13302, data: { id: "model-1" } });
  });

  it("状态映射为 StartMotion，模型事件映射为 SetModel", async () => {
    const socket = new FakeLveSocket("ws://x");
    const { output } = await connect(socket, {
      stateMotions: { thinking: "think" },
    });

    output.send({ type: "state", state: "thinking", at: 1 });
    output.send({ type: "model", modelId: "model-2" });

    const messages = socket.parsed();
    expect(messages[1]).toEqual({ msg: 13200, data: { id: "model-1", mtn: "think" } });
    expect(messages[2]).toEqual({ msg: 13000, data: { id: "model-2" } });
  });

  it("连接关闭后 health 为 false", async () => {
    const socket = new FakeLveSocket("ws://x");
    const { output } = await connect(socket);
    expect((await output.health()).ok).toBe(true);
    socket.close();
    expect((await output.health()).ok).toBe(false);
  });
});
