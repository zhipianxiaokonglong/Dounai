/**
 * 结构化提示。
 *
 * core 只描述「发生了什么」，不携带任何用户可见文案；
 * 具体中文由各 UI 的 presentation 层按 `code` + `params` 渲染。
 */
export type NoticeModule = "input" | "llm" | "output" | "core";

export type NoticeCode =
  | "module_unavailable"
  | "timeout"
  | "upstream_rejected"
  | "contract_error"
  | "unknown_error"
  | "input_degraded"
  | "output_degraded"
  | "audio_unavailable"
  | "image_not_supported"
  | "image_type_unsupported"
  | "image_too_large"
  | "asr_empty"
  | "asr_unavailable"
  | "prompt_stale"
  | "computer_unavailable"
  | "computer_failed";

export interface Notice {
  code: NoticeCode;
  module: NoticeModule;
  retryable: boolean;
  params?: Record<string, string | number>;
}
