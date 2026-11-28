import { describe, expect, it } from "vitest";
import { VtsOutput, type VtsSocket } from "../apps/web/src/avatar/output/vts.js";

class FakeVtsSocket implements VtsSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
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
    for (const listener of this.listeners.get("open") ?? []) listener({});
  }

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((item) => JSON.parse(item));
  }
}

async function connectVts(token = "token-1") {
  const socket = new FakeVtsSocket();
  const output = new VtsOutput();
  const pending = output.connect({
    driverId: "vts",
    options: { token, socketFactory: () => socket, connectTimeoutMs: 1000 },
  });
  socket.open();
  const capabilities = await pending;
  return { output, socket, capabilities };
}

describe("VtsOutput", () => {
  it("连接后发送 AuthenticationRequest", async () => {
    const { socket } = await connectVts();
    const first = socket.parsed()[0];
    expect(first?.apiName).toBe("VTubeStudioPublicAPI");
    expect(first?.messageType).toBe("AuthenticationRequest");
    expect((first?.data as Record<string, unknown>).authenticationToken).toBe("token-1");
  });

  it("speech 注入 ParamMouthOpenY 并限制在 0..1", async () => {
    const { output, socket } = await connectVts();
    output.send({ type: "speech", level: 1.5, audioTime: 0.2 });

    const message = socket.parsed().at(-1);
    expect(message?.messageType).toBe("InjectParameterDataRequest");
    const values = (message?.data as { parameterValues: Array<{ id: string; value: number }> })
      .parameterValues;
    expect(values[0]).toEqual({ id: "ParamMouthOpenY", value: 1 });
  });

  it("情绪触发 ExpressionActivationRequest", async () => {
    const { output, socket } = await connectVts();
    output.send({ type: "emotion", emotion: "joy", intensity: 1, at: 1 });
    const message = socket.parsed().at(-1);
    expect(message?.messageType).toBe("ExpressionActivationRequest");
    expect((message?.data as Record<string, unknown>).expressionFile).toBe("joy.exp3.json");
  });

  it("缺少 token 时拒绝连接，交由 AvatarBus 回退", async () => {
    const output = new VtsOutput();
    await expect(
      output.connect({ driverId: "vts", options: { token: "" } }),
    ).rejects.toThrow("token");
  });
});
