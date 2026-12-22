import { expect, it } from "vitest";
import { noonZone } from "./helpers/noon-zone.js";

it("whatever the hour, it is past noon there", () => {
  for (let hour = 0; hour < 24; hour++) {
    const now = new Date(Date.UTC(2026, 0, 15, hour, 59));
    expect(now.toLocaleTimeString("en-GB", { timeZone: noonZone(now) }), `${hour} UTC`).toBe("12:59:00");
  }
});
