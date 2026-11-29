/**
 * Live proof that the shell sends a shape whitelist and parses the optional
 * `final.actions` field from a real OmniNexus instance.
 *
 * Gated so normal test runs never depend on a running model layer.
 * Run with: DOUNAI_LIVE_ACTIONS=1 npx vitest run tests/integration/aux-live.test.ts
 */

import { describe, expect, it } from "vitest";
import { LLMAdapter } from "@dounai/core";

const live = process.env.DOUNAI_LIVE_ACTIONS === "1";
const ALLOWED = ["comfort", "encourage", "nod", "wave", "shy"];

describe.skipIf(!live)("live auxiliary actions", () => {
  it("发送 avatar_actions 并解析 final.actions", async () => {
    const adapter = new LLMAdapter("http://127.0.0.1:8102");
    const final = await adapter.runTurn(
      {
        eventId: crypto.randomUUID(),
        parts: [
          {
            modality: "text",
            content:
              "请写一段 300 字以上的温柔晚安语，语气开心一点，结尾鼓励我，多用一点可爱的比喻。",
          },
        ],
        avatarActions: ALLOWED,
      },
      {},
    );

    expect(final.content.length).toBeGreaterThan(80);
    const ids = (final.actions ?? []).map((action) => action.id);
    expect(ids.length).toBeLessThanOrEqual(2);
    expect(ids.every((id) => ALLOWED.includes(id))).toBe(true);
  }, 60_000);
});
