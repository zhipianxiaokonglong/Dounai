/** Transport port. Implementations live in the host (WebView/Tauri/Node). */

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { once?: boolean },
  ): void;
}

export interface HttpRequest {
  url: string;
  method: string;
  body?: string;
  /** Binary body for image/audio uploads. */
  bodyBytes?: Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

export interface HttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
  elapsedMs: number;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
  requestStream(req: HttpRequest, onChunk: (chunk: string) => boolean | void): Promise<void>;
}

export class TransportError extends Error {
  readonly kind: string;

  constructor(kind: string, message: string) {
    super(message);
    this.name = "TransportError";
    this.kind = kind;
  }
}
