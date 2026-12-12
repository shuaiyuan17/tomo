import { describe, expect, it } from "vitest";
import { familyMonths } from "../src/sessions/transcript-names.js";

describe("familyMonths", () => {
  it("lists the months of the canonical archives, newest first", () => {
    expect(familyMonths("dm_alex", [
      "_archive_dm_alex_2026-01.jsonl",
      "dm_alex.jsonl",
      "_archive_dm_alex_2026-03.jsonl",
      "_archive_dm_alex_2025-12.jsonl",
    ])).toEqual(["2026-03", "2026-01", "2025-12"]);
  });

  it("includes a month that has only a legacy sidecar left", () => {
    expect(familyMonths("dm_alex", [
      "_archive_dm_alex_2026-02.legacy-20260301-120000.jsonl",
    ])).toEqual(["2026-02"]);
  });

  it("unions both sources once each, newest first", () => {
    expect(familyMonths("dm_alex", [
      "_archive_dm_alex_2026-01.jsonl",
      "_archive_dm_alex_2026-01.legacy-20260201-000000.jsonl",
      "_archive_dm_alex_2026-01.legacy-20260201-000000-2.jsonl",
      "_archive_dm_alex_2026-04.legacy-20260501-000000.jsonl",
      "_archive_dm_alex_2026-02.jsonl",
    ])).toEqual(["2026-04", "2026-02", "2026-01"]);
  });

  it("ignores other stems, quarantines, compaction archives and stray names", () => {
    expect(familyMonths("dm_a", [
      "_archive_dm_ab_2026-01.jsonl",
      "_archive_dm_a_b_2026-01.jsonl",
      "_archive_DM_A_2026-01.jsonl",
      "_archive_dm_a_2026-02.ambiguous-20260301-000000.jsonl",
      "_archive_dm_a_2026-03.jsonl.tmp",
      "_archive_dm_a_2026-3.jsonl",
      "_archive_dm_a_2026-05.legacy-oops.jsonl",
      "_archive_0f1e2d3c-sdk-session.jsonl",
      "dm_a.legacy-20260101-000000.jsonl",
    ])).toEqual([]);
  });

  it("treats a dot in a migrated stem literally", () => {
    expect(familyMonths("dm_a.0123456789ab", [
      "_archive_dm_a.0123456789ab_2026-01.jsonl",
      "_archive_dm_aX0123456789ab_2026-02.jsonl",
    ])).toEqual(["2026-01"]);
  });
});
