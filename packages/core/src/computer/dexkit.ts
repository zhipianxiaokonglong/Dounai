/**
 * DexKit HTTP 适配器：把 `ComputerUsePort` 落到本地语义 API。
 *
 * 契约来源：`DexKit/docs/api.md`（唯一真源）。本文件只做传输与信封校验，
 * 不做任务规划、不做审批；真实桌面控制发生在 DexKit 进程内。
 */

import type { HttpClient, HttpResponse } from "../ports/http.js";
import { createFetchHttpClient } from "../upstream/fetch_transport.js";
import type {
  ComputerActRequest,
  ComputerHealth,
  ComputerObserveRequest,
  ComputerResult,
  ComputerUsePort,
  SemanticToolName,
} from "./contract.js";

export const DEXKIT_TIMEOUTS = {
  health: 3_000,
  observe: 30_000,
  act: 15_000,
  cancel: 5_000,
} as const;

// screen.look may include a 2560x1440 PNG screenshot (base64 data URL is ~2 MB+).
const MAX_RESULT_CHARS = 12_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimBase(base: string): string {
  return base.replace(/\/+$/, "");
}

function errorCode(payload: unknown): string {
  if (!isRecord(payload)) return "adapter_bad_response";
  const error = isRecord(payload.error) ? payload.error : null;
  return error && typeof error.code === "string" ? error.code : "adapter_bad_response";
}

export class DexKitComputerPort implements ComputerUsePort {
  private readonly base: string;
  private readonly http: HttpClient;

  constructor(base: string, http: HttpClient = createFetchHttpClient()) {
    this.base = trimBase(base);
    this.http = http;
  }

  /** 当前配置的基址（设置页展示用；不含密钥）。 */
  endpoint(): string {
    return this.base;
  }

  async health(): Promise<ComputerHealth> {
    try {
      const response = await this.http.request({
        url: `${this.base}/v1/health`,
        method: "GET",
        timeoutMs: DEXKIT_TIMEOUTS.health,
      });
      if (response.status < 200 || response.status >= 400) {
        return { ok: false, status: "unreachable", detail: `HTTP ${response.status}` };
      }
      const payload = JSON.parse(response.body) as unknown;
      if (!isRecord(payload)) return { ok: false, status: "bad_response" };
      const adapter = isRecord(payload.adapter) ? payload.adapter : {};
      return {
        ok: payload.status === "ok",
        status: typeof payload.status === "string" ? payload.status : "unknown",
        adapter: typeof adapter.adapter === "string" ? adapter.adapter : undefined,
        contractVersion:
          typeof payload.contract_version === "string" ? payload.contract_version : undefined,
        detail: typeof adapter.detail === "string" ? adapter.detail : undefined,
      };
    } catch {
      return { ok: false, status: "unreachable" };
    }
  }

  observe(request: ComputerObserveRequest): Promise<ComputerResult> {
    return this.call(request.tool, request.arguments, DEXKIT_TIMEOUTS.observe);
  }

  act(request: ComputerActRequest): Promise<ComputerResult> {
    return this.call(request.tool, request.arguments, DEXKIT_TIMEOUTS.act);
  }

  async cancel(_taskId: string): Promise<void> {
    try {
      await this.http.request({
        url: `${this.base}/v1/tasks/cancel`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "dounai_user_request" }),
        timeoutMs: DEXKIT_TIMEOUTS.cancel,
      });
    } catch {
      // 急停路径不向上抛：调用方的本地状态必须照常收敛。
    }
  }

  private async call(
    tool: SemanticToolName,
    arguments_: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<ComputerResult> {
    let response: HttpResponse;
    try {
      response = await this.http.request({
        url: `${this.base}/v1/tools/${encodeURIComponent(tool)}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(arguments_),
        timeoutMs,
      });
    } catch {
      return { ok: false, code: "adapter_unreachable" };
    }

    let payload: unknown = null;
    if (response.body.length <= MAX_RESULT_CHARS) {
      try {
        payload = JSON.parse(response.body) as unknown;
      } catch {
        payload = null;
      }
    }

    if (!isRecord(payload)) {
      return { ok: false, code: "adapter_bad_response" };
    }
    if (payload.ok !== true || response.status >= 400) {
      return { ok: false, code: errorCode(payload) };
    }
    const result = payload.result;
    return {
      ok: true,
      data: result,
      summary: summarize(tool, result),
    };
  }
}

/** 只生成面向用户的短句，不把屏幕正文塞进字幕。 */
function summarize(tool: SemanticToolName, result: unknown): string {
  if (!isRecord(result)) return tool;
  switch (tool) {
    case "screen.look": {
      const count = Array.isArray(result.elements) ? result.elements.length : 0;
      return count > 0 ? `看到 ${count} 个可操作元素` : "看到当前窗口";
    }
    case "screen.focus":
      return typeof result.focused === "string" ? `已切到 ${result.focused}` : "已切换窗口";
    case "pointer.click":
      return "已点击";
    case "pointer.drag":
      return "已拖动";
    case "pointer.scroll":
      return "已滚动";
    case "keyboard.type":
      return "已输入";
    case "keyboard.hotkey":
      return "已按键";
    case "app.launch":
      return typeof result.launched === "string" ? `已启动 ${result.launched}` : "已启动";
    case "task.stop":
      return "已停止";
  }
}
