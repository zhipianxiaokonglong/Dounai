/**
 * 把内部错误归类成结构化提示。
 *
 * 只做分类，不生成文案；UI 侧 `presentation/notices.ts` 负责中文。
 */

import type { Notice, NoticeModule } from "../contracts/notice.js";
import { ContractError } from "../contracts/index.js";
import {
  TimeoutError,
  UpstreamRejectedError,
  UpstreamUnavailableError,
} from "../upstream/adapters.js";

function normalizeModule(module: string): NoticeModule {
  if (module === "omninexus" || module === "llm") return "llm";
  if (module === "input") return "input";
  if (module === "output") return "output";
  return "core";
}

export function toNotice(error: unknown): Notice {
  if (error instanceof TimeoutError) {
    return {
      code: "timeout",
      module: normalizeModule(error.module),
      retryable: true,
      params: { stage: error.stage },
    };
  }
  if (error instanceof UpstreamUnavailableError) {
    return {
      code: "module_unavailable",
      module: normalizeModule(error.module),
      retryable: true,
    };
  }
  if (error instanceof UpstreamRejectedError) {
    return {
      code: "upstream_rejected",
      module: normalizeModule(error.module),
      retryable: error.upstream.retryable,
      params: { upstreamCode: error.upstream.code },
    };
  }
  if (error instanceof ContractError) {
    return {
      code: "contract_error",
      module: normalizeModule(error.source),
      retryable: false,
    };
  }
  return { code: "unknown_error", module: "core", retryable: true };
}

export function moduleUnavailable(module: NoticeModule): Notice {
  return { code: "module_unavailable", module, retryable: true };
}
