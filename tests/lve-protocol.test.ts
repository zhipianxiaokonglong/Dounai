import { describe, expect, it } from "vitest";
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
    expect(messages[1]).toEqual({
      msg: 13200,
      msgId: 2,
      data: { id: 0, type: 0, mtn: "idle" },
    });
    expect(messages[2]).toEqual({
      msg: 13000,
      msgId: 3,
      data: { id: 0, file: "D:\\models\\other.model.json" },
    });
  });

  it("连接关闭后 health 为 false", async () => {
    const socket = new FakeLveSocket();
    const { output } = await connect(socket);
    expect((await output.health()).ok).toBe(true);
    socket.close();
    expect((await output.health()).ok).toBe(false);
  });
});
