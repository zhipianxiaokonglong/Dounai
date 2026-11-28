/**
 * 会话 ID 的本地持久化实现（宿主侧）。
 *
 * core 只依赖 `SessionStore` 端口；WebView 用 localStorage，
 * 未来 BFF/多端可替换为服务端会话。
 */

import { createSessionId, isSessionId, type SessionStore } from "@dounai/core";

const KEY = "dounai.session_id";

export class LocalSessionStore implements SessionStore {
  private value: string | null = null;

  constructor(private readonly storage: Storage | null = safeStorage()) {
    this.value = this.read();
  }

  current(): string | null {
    return this.value;
  }

  newId(): string {
    const id = createSessionId();
    this.set(id);
    return id;
  }

  set(id: string): void {
    this.value = id;
    try {
      this.storage?.setItem(KEY, id);
    } catch {
      // localStorage 不可用时退化为内存会话
    }
  }

  clear(): void {
    this.value = null;
    try {
      this.storage?.removeItem(KEY);
    } catch {
      // 同上
    }
  }

  private read(): string | null {
    try {
      const stored = this.storage?.getItem(KEY);
      return stored && isSessionId(stored) ? stored : null;
    } catch {
      return null;
    }
  }
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
