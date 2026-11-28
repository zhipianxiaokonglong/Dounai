/**
 * 媒体地址解析端口（宿主侧实现）。
 *
 * core 只返回 `audioRef`；Web/Tauri 把相对引用拼到 output 基址，
 * 未来 BFF 可替换为签名 URL 或鉴权代理地址。
 */

import { resolveAudioUrl, type Endpoints } from "@dounai/core";

export interface MediaResolver {
  resolve(audioRef: string | null): string | null;
}

export function createMediaResolver(endpoints: Endpoints): MediaResolver {
  return {
    resolve: (audioRef) => resolveAudioUrl(endpoints.output, audioRef),
  };
}
