/**
 * VTube Studio driver（Phase 4 脚手架）。
 *
 * 使用 VTS 公开 WebSocket API：
 *   ws://127.0.0.1:8001
 *   请求外壳：apiName/apiVersion/requestID/messageType/data
 *
 * 需要用户在 VTS 中授权一次并填入 token；未安装/未授权时连接失败，
 * AvatarBus 会自动回退 logo。当前只实现口型参数注入、表情和模型加载。
 */

import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarHealth,
  AvatarOutput,
  AvatarVendorMeta,
} from "./types.js";

const OPEN = 1;
const API_NAME = "VTubeStudioPublicAPI";
const API_VERSION = "1.0";

export interface VtsSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: unknown) => void,
  ): void;
}

export type VtsSocketFactory = (url: string) => VtsSocket;

export interface VtsOutputOptions {
  url?: string;
  token?: string;
  pluginName?: string;
  pluginDeveloper?: string;
  mouthParameter?: string;
  expressionMap?: Record<string, string>;
  socketFactory?: VtsSocketFactory;
  connectTimeoutMs?: number;
}

function defaultSocket(url: string): VtsSocket {
  return new WebSocket(url) as unknown as VtsSocket;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export class VtsOutput implements AvatarOutput {
  readonly meta: AvatarVendorMeta = {
    id: "vts",
    label: "VTube Studio",
    version: "1",
    displayName: "VTube Studio",
    description: "VTube Studio 公开 WebSocket API（实验）",
    platforms: ["win", "mac"],
    transport: "ws",
  };

  private socket: VtsSocket | null = null;
  private options: VtsOutputOptions = {};
  private modelId = "";
  private connected = false;
  private requestSeq = 0;
  private readonly listeners = new Set<(event: AvatarEvent) => void>();

  async connect(config: AvatarConfig): Promise<AvatarCapabilities> {
    // 新宿主把私有配置放在 config.config；旧单测仍用 config.options。
    const raw =
      config.config && typeof config.config === "object"
        ? config.config
        : config.options;
    this.options = (raw ?? {}) as VtsOutputOptions;
    this.modelId = config.modelId ?? "";
    if (!this.options.token) {
      throw new Error("VTube Studio 需要先授权并填入 token");
    }

    const url = this.options.url ?? "ws://127.0.0.1:8001";
    const factory = this.options.socketFactory ?? defaultSocket;
    const socket = factory(url);
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // ignore
        }
        reject(new Error(`VTS 连接超时：${url}`));
      }, this.options.connectTimeoutMs ?? 5_000);

      socket.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`VTS 连接失败：${url}`));
      });
      socket.addEventListener("close", () => {
        this.connected = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`VTS 连接关闭：${url}`));
        }
      });
      socket.addEventListener("message", (event) => this.handleMessage(event));
    });

    this.connected = true;
    this.request("AuthenticationRequest", {
      pluginName: this.options.pluginName ?? "Dounai",
      pluginDeveloper: this.options.pluginDeveloper ?? "Dounai",
      authenticationToken: this.options.token,
    });
    return this.capabilities();
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // ignore
    }
  }

  send(event: AvatarEvent): void {
    if (!this.connected) throw new Error("VTS 未连接");
    switch (event.type) {
      case "speech": {
        this.request("InjectParameterDataRequest", {
          faceFound: true,
          mode: "set",
          parameterValues: [
            {
              id: this.options.mouthParameter ?? "ParamMouthOpenY",
              value: clamp01(event.level),
            },
          ],
        });
        break;
      }
      case "emotion": {
        if (!event.emotion) break;
        const expression = this.options.expressionMap?.[event.emotion] ?? `${event.emotion}.exp3.json`;
        this.request("ExpressionActivationRequest", {
          expressionFile: expression,
          fadeTime: 0.25,
        });
        break;
      }
      case "model":
        this.modelId = event.modelId;
        this.request("ModelLoadRequest", { modelID: event.modelId });
        break;
      default:
        break;
    }
  }

  onEvent(listener: (event: AvatarEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async health(): Promise<AvatarHealth> {
    if (this.socket && this.socket.readyState === OPEN && this.connected) {
      return { ok: true };
    }
    return { ok: false, detail: "VTS 未连接" };
  }

  private request(messageType: string, data: unknown): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    this.requestSeq += 1;
    socket.send(
      JSON.stringify({
        apiName: API_NAME,
        apiVersion: API_VERSION,
        requestID: `dounai-${this.requestSeq}`,
        messageType,
        data,
      }),
    );
  }

  private handleMessage(event: unknown): void {
    const raw = (event as { data?: unknown }).data;
    if (typeof raw !== "string") return;
    try {
      const parsed = JSON.parse(raw) as { messageType?: string; data?: unknown };
      if (parsed.messageType === "ModelLoadedEvent") {
        for (const listener of this.listeners) {
          listener({ type: "motion", name: "model-loaded" });
        }
      }
    } catch {
      // 非 JSON 帧忽略
    }
  }

  private capabilities(): AvatarCapabilities {
    return {
      contractVersion: 1,
      // 未校准前不向宿主声明任何情绪/动作能力。
      emotions: [],
      actions: [],
      parameterOverride: true,
      lipSync: "envelope",
      modelSwitch: true,
      maxRateHz: 30,
      platforms: ["win", "mac"],
      transport: "ws",
      // 旧 UI 兼容字段（实验适配器）
      expressions: true,
      motions: false,
      sceneSwitch: false,
      prosody: false,
    };
  }
}
