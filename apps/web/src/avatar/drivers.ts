/**
 * 形象 driver 注册表。
 *
 * main.ts 只按 id 取 descriptor，不再写 `if (driver === "lve")`：
 * 新增 driver 时注册一个 descriptor 即可，主流程不变。
 * 具体配置字段仍由设置页维护（下一步可迁移为 configs[driverId]）。
 */

import type { AvatarOutput } from "./output/types.js";
import { LveOutput } from "./output/lve.js";

export interface AvatarDriverDescriptor {
  id: string;
  label: string;
  /** null 表示该 driver 由内置 DomAvatarOutput 承担。 */
  create(): AvatarOutput | null;
}

export const AVATAR_DRIVERS: AvatarDriverDescriptor[] = [
  {
    id: "logo",
    label: "内置 Logo",
    create: () => null,
  },
  {
    id: "lve",
    label: "Live2DViewerEX",
    create: () => new LveOutput(),
  },
];

export function getAvatarDriver(id: string): AvatarDriverDescriptor | null {
  return AVATAR_DRIVERS.find((driver) => driver.id === id) ?? null;
}

export function createAvatarDriver(id: string): AvatarOutput | null {
  return getAvatarDriver(id)?.create() ?? null;
}
