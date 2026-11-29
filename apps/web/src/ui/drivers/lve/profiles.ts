/**
 * LVE 模型 profile 辅助函数。
 *
 * 多模型配置由 lve-config 的 profiles/activeProfileId 维护；这里只保留
 * 兼容旧测试/旧 UI 的小工具。
 */

import {
  upsertProfile,
  type LveDriverConfig,
  type LveProfile,
} from "../../../avatar/output/lve-config.js";

export type { LveProfile };

/** 按模型路径查找 profile（旧接口）。 */
export function profileForModel(
  config: LveDriverConfig,
  modelFile: string,
): LveProfile | null {
  if (!modelFile) return null;
  return (
    Object.values(config.profiles).find(
      (profile) => profile.source === "local" && profile.modelFile === modelFile,
    ) ?? null
  );
}

/** 写入/更新一个 profile；默认不切换 active。 */
export function withProfile(
  config: LveDriverConfig,
  profile: LveProfile,
): LveDriverConfig {
  return upsertProfile(config, profile);
}
