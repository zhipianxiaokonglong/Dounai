/**
 * 测试用 driver：不连接任何外部程序，只记录事件。
 */

import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarHealth,
  AvatarOutput,
  AvatarVendorMeta,
} from "./types.js";

export interface FakeAvatarOptions {
  id?: string;
  displayName?: string;
  capabilities?: Partial<AvatarCapabilities>;
  failConnect?: boolean;
  failSend?: boolean;
  external?: boolean;
}

const BASE_CAPABILITIES: AvatarCapabilities = {
  contractVersion: 1,
  emotions: [],
  actions: [],
  parameterOverride: false,
  lipSync: "none",
  modelSwitch: true,
  maxRateHz: 30,
  platforms: ["win", "mac", "linux"],
  transport: "inproc",
  // 旧测试/旧 UI 兼容字段
  expressions: true,
  motions: true,
  sceneSwitch: false,
  prosody: true,
};

export class FakeAvatarOutput implements AvatarOutput {
  readonly meta: AvatarVendorMeta;
  readonly external: boolean;
  readonly sent: AvatarEvent[] = [];
  connected = false;
  failConnect: boolean;
  failSend: boolean;
  private readonly capabilities: AvatarCapabilities;
  private readonly listeners = new Set<(event: AvatarEvent) => void>();

  constructor(options: FakeAvatarOptions = {}) {
    this.meta = {
      id: options.id ?? "fake",
      label: options.displayName ?? "Fake Avatar",
      version: "1",
      displayName: options.displayName ?? "Fake Avatar",
      description: "测试用形象 driver",
      platforms: ["win", "mac", "linux"],
      transport: "inproc",
    };
    this.capabilities = { ...BASE_CAPABILITIES, ...options.capabilities };
    this.failConnect = options.failConnect ?? false;
    this.failSend = options.failSend ?? false;
    this.external = options.external ?? false;
  }

  async connect(_config: AvatarConfig): Promise<AvatarCapabilities> {
    if (this.failConnect) throw new Error(`${this.meta.id} connect failed`);
    this.connected = true;
    return this.capabilities;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  send(event: AvatarEvent): void {
    if (this.failSend) throw new Error(`${this.meta.id} send failed`);
    if (!this.connected) throw new Error(`${this.meta.id} not connected`);
    this.sent.push(event);
  }

  onEvent(listener: (event: AvatarEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 测试中模拟外部 viewer 回报事件。 */
  emit(event: AvatarEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async health(): Promise<AvatarHealth> {
    return this.connected ? { ok: true } : { ok: false, detail: "未连接" };
  }
}
