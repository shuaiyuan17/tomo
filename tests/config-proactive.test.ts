import { describe, expect, it } from "vitest";
import { proactiveDeliverySummary } from "../src/cli/config/proactive.js";

describe("tomo config → Proactive messages", () => {
  it("names the current setting, the default when unset, and an env override", () => {
    expect(proactiveDeliverySummary(undefined, {})).toBe("Proactive messages: Your chat (not set)");
    expect(proactiveDeliverySummary("app", {})).toBe("Proactive messages: The app, plus a ping in your chat");
    expect(proactiveDeliverySummary("app-only", { TOMO_PROACTIVE_DELIVERY: "chat" }))
      .toBe("Proactive messages: The app only. TOMO_PROACTIVE_DELIVERY=chat is set and overrides config.json.");
  });
});
