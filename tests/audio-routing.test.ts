import { describe, expect, it } from "vitest";
import { chooseAudioRoute } from "../apps/web/src/ui/audio-route.js";
import type { AvatarCapabilities } from "../apps/web/src/avatar/output/types.js";

function caps(audioPlayback: "host" | "adapter"): Pick<AvatarCapabilities, "audioPlayback"> {
  return { audioPlayback };
}

const playable = { playSpeech: async () => true };

describe("audio route", () => {
  it("默认宿主播放", () => {
    expect(chooseAudioRoute(caps("host"), playable)).toBe("host");
    expect(chooseAudioRoute(null, playable)).toBe("host");
  });

  it("适配器声明 adapter 且有 playSpeech 时交给适配器", () => {
    expect(chooseAudioRoute(caps("adapter"), playable)).toBe("adapter");
  });

  it("adapter 能力但未实现 playSpeech 时回退宿主", () => {
    expect(chooseAudioRoute(caps("adapter"), {})).toBe("host");
  });
});
