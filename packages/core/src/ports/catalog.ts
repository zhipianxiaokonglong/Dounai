import type { ModelEntry, PromptProfile } from "../contracts/index.js";

/** 模型 / 提示词目录端口；BFF 可替换为 HTTP 目录服务。 */
export interface CatalogPort {
  listModels(): Promise<ModelEntry[]>;
  listPromptProfiles(): Promise<PromptProfile[]>;
}
