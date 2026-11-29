/**
 * 内置 DOM 形象 driver：把现有 AvatarRenderer 包装成 AvatarOutput。
 *
 * 行为与旧路径完全一致：mount/setState/setEmotion/setSpeakingLevel。
 * 这样 AvatarBus 可以先接管 logo，而不改任何视觉实现。
 */

import type { AvatarContext, AvatarRenderer } from "../types.js";
import type {
  AvatarCapabilities,
  AvatarConfig,
  AvatarEvent,
  AvatarHealth,
  AvatarOutput,
  AvatarVendorMeta,
} from "./types.js";

const DOM_CAPABILITIES: AvatarCapabilities = {
  contractVersion: 1,
  emotions: [],
  actions: [],
  parameterOverride: false,
  lipSync: "envelope",
  modelSwitch: false,
  maxRateHz: 60,
  platforms: ["win", "mac", "linux"],
  transport: "inproc",
  // 旧 UI 兼容字段
  expressions: false,
  motions: false,
  sceneSwitch: false,
  prosody: false,
};

export class DomAvatarOutput implements AvatarOutput {
  readonly meta: AvatarVendorMeta;
  private connected = false;

  constructor(
    private readonly renderer: AvatarRenderer,
    private readonly host: HTMLElement,
    private readonly context: AvatarContext,
  ) {
    this.meta = {
      id: renderer.id,
      label: renderer.displayName,
      version: "1",
      displayName: renderer.displayName,
      description: "内置 DOM 形象（当前为产品 logo）",
      platforms: ["win", "mac", "linux"],
      transport: "inproc",
    };
  }

  async connect(_config: AvatarConfig): Promise<AvatarCapabilities> {
    if (!this.connected) {
      await this.renderer.mount(this.host, this.context);
      this.connected = true;
    }
    return DOM_CAPABILITIES;
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    this.renderer.unmount();
    this.connected = false;
  }

  send(event: AvatarEvent): void {
    if (!this.connected) return;
    switch (event.type) {
      case "state":
        this.renderer.setState(event.state);
        break;
      case "emotion":
        this.renderer.setEmotion(event.emotion);
        break;
      case "speech":
        this.renderer.setSpeakingLevel(clamp01(event.level));
        break;
      default:
        // 内置 DOM driver 不消费 model/motion/prosody/parameter。
        break;
    }
  }

  onEvent(_listener: (event: AvatarEvent) => void): () => void {
    // DOM driver 不反向上报事件；保留空实现以统一接口。
    return () => undefined;
  }

  async health(): Promise<AvatarHealth> {
    return this.connected ? { ok: true } : { ok: false, detail: "未挂载" };
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
