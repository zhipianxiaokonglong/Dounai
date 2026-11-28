/** 会话标识存储端口。实现可以是 localStorage、内存或服务端。 */
export interface SessionStore {
  current(): string | null;
  /** 生成并持久化一个新会话 ID，返回它。 */
  newId(): string;
  set(id: string): void;
  clear(): void;
}
