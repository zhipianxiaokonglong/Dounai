/**
 * 形象 driver 注册表。
 *
 * 宿主只认识 id、label、external 与私有 config；LVE 的模型 / motion 字段
 * 只在 descriptor.prepare 与 renderSettings 里出现。
 */

import type { AvatarOutput } from "./output/types.js";
import { LveOutput } from "./output/lve.js";
import { Webl2dOutput } from "./output/webl2d.js";
import { readLveConfig } from "./output/lve-config.js";
import { discoverLve } from "../ui/bridge.js";
import { mountLveSettings } from "../ui/drivers/lve/settings.js";
import { mountWebl2dSettings } from "../ui/drivers/webl2d/settings.js";

export interface AvatarDriverSettingsContext {
  /** 当前适配器的私有配置（宿主原样保存，不解释） */
  getDriverConfig(): unknown;
  /** 保存私有配置并请求悬浮窗重连 */
  saveDriverConfig(config: unknown): Promise<void>;
  setNote(message: string, tone?: "ok" | "error" | "info"): void;
}

export interface AvatarDriverDescriptor {
  id: string;
  label: string;
  /** true 表示外部展示器（宿主不渲染 Live2D），false 表示内置 */
  external?: boolean;
  /** null 表示由内置 DomAvatarOutput 承担 */
  create(): AvatarOutput | null;
  /** 连接前解析动态配置（例如 LVE 的 app_port） */
  prepare?(config: unknown): Promise<unknown>;
  /** 该适配器自己的设置区；返回清理函数，宿主重渲染前调用。 */
  renderSettings?(host: HTMLElement, ctx: AvatarDriverSettingsContext): void | (() => void);
}

export const AVATAR_DRIVERS: AvatarDriverDescriptor[] = [
  {
    id: "logo",
    label: "内置 Logo",
    external: false,
    create: () => null,
  },
  {
    id: "webl2d",
    label: "内置 Live2D 窗口",
    external: false,
    create: () => new Webl2dOutput(),
    renderSettings: (host, ctx) => mountWebl2dSettings(host, ctx),
  },
  {
    id: "lve",
    label: "Live2DViewerEX",
    external: true,
    create: () => new LveOutput(),
    prepare: async (config) => {
      const lve = readLveConfig(config);
      // 默认跟随 LVE 的 app_port；只有显式“固定地址”才保留手填 URL。
      const pinned = Boolean(lve.pinUrl);
      try {
        const found = await discoverLve();
        if (!pinned) lve.url = found.url;
      } catch {
        // 发现失败仍使用当前地址；连接失败会回退 Logo。
      }
      return lve;
    },
    renderSettings: (host, ctx) => mountLveSettings(host, ctx),
  },
];

export function getAvatarDriver(id: string): AvatarDriverDescriptor | null {
  return AVATAR_DRIVERS.find((driver) => driver.id === id) ?? null;
}

export function createAvatarDriver(id: string): AvatarOutput | null {
  return getAvatarDriver(id)?.create() ?? null;
}
