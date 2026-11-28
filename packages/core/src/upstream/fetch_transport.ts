/** Fetch-only HttpClient used by Node tests and non-Tauri hosts. */

import {
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  TransportError,
} from "../ports/http.js";

async function request(req: HttpRequest): Promise<HttpResponse> {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), req.timeoutMs ?? 30_000);
  if (req.signal) {
    req.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  try {
    const init = {
      method: req.method,
      headers: req.headers,
      body: req.bodyBytes ?? req.body,
      signal: controller.signal,
    } as Parameters<typeof fetch>[1];
    const response = await fetch(req.url, init);
    const body = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { status: response.status, body, headers, elapsedMs: Date.now() - started };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new TransportError("timeout", `请求超时：${req.url}`);
    }
    throw new TransportError("unavailable", describeFetchFailure(error, req.url));
  } finally {
    clearTimeout(timeout);
  }
}

async function requestStream(
  req: HttpRequest,
  onChunk: (chunk: string) => boolean | void,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), req.timeoutMs ?? 120_000);
  try {
    const response = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: controller.signal,
    });
    if (!response.ok) throw new TransportError("http", `上游返回 ${response.status}`);
    if (!response.body) throw new TransportError("unavailable", "响应没有流式正文");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (onChunk(decoder.decode(value, { stream: true })) === true) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new TransportError("timeout", `请求超时：${req.url}`);
    }
    if (error instanceof TransportError) throw error;
    throw new TransportError("unavailable", describeFetchFailure(error, req.url));
  } finally {
    clearTimeout(timeout);
  }
}

function describeFetchFailure(error: unknown, url: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
    return `${url} 无法访问。若服务确实在运行，通常是跨域/网络代理问题。`;
  }
  return message;
}

export function createFetchHttpClient(): HttpClient {
  return { request, requestStream };
}
