/**
 * 语音播放路线：宿主播放，还是交给适配器（LVE PlaySound）。
 *
 * 纯函数，便于单测；宿主只按能力路由，不判断具体厂商。
 */

import type { AvatarCapabilities, AvatarOutput } from "../avatar/output/types.js";

export type AudioRoute = "host" | "adapter";

export function chooseAudioRoute(
  capabilities: Pick<AvatarCapabilities, "audioPlayback"> | null,
  adapter: Pick<AvatarOutput, "playSpeech"> | null,
): AudioRoute {
  if (capabilities?.audioPlayback !== "adapter") return "host";
  return adapter && typeof adapter.playSpeech === "function" ? "adapter" : "host";
}
