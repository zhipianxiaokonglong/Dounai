/**
 * 本地对话历史（宿主侧）。
 *
 * 产品决策：只持久化文本与标签，不持久化任何音频 URL。
 * `audio_ref` 是上游临时缓存，重启后可能失效；把过期 URL 当永久地址
 * 会造成"有按钮但点了没声音"。历史消息在 UI 上明确标注「音频未保留」。
 */

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  modality?: "text" | "image" | "audio";
  emotion?: string | null;
  /** 这条回答当时是否有音频；重启后音频不保证可重播。 */
  hadAudio?: boolean;
  at: number;
}

const PREFIX = "dounai.history.";
const MAX_MESSAGES = 200;

export class LocalHistoryStore {
  constructor(private readonly storage: Storage | null = safeStorage()) {}

  load(sessionId: string): HistoryMessage[] {
    try {
      const raw = this.storage?.getItem(PREFIX + sessionId);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isMessage);
    } catch {
      return [];
    }
  }

  append(sessionId: string, message: Omit<HistoryMessage, "at">): void {
    const list = this.load(sessionId);
    list.push({ ...message, at: Date.now() });
    const trimmed = list.slice(-MAX_MESSAGES);
    try {
      this.storage?.setItem(PREFIX + sessionId, JSON.stringify(trimmed));
    } catch {
      // 配额满或存储不可用：历史是增强能力，不阻断对话
    }
  }

  clear(sessionId: string): void {
    try {
      this.storage?.removeItem(PREFIX + sessionId);
    } catch {
      // 同上
    }
  }
}

function isMessage(value: unknown): value is HistoryMessage {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    (item.role === "user" || item.role === "assistant") &&
    typeof item.text === "string" &&
    typeof item.at === "number"
  );
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
