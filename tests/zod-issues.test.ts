import { describe, expect, it } from "vitest";
import { z } from "zod";
import { zodIssueDetail } from "../src/zod-issues.js";

describe("zodIssueDetail", () => {
  it("prefixes each issue with its dotted path and joins them with '; '", () => {
    const schema = z.object({ a: z.object({ b: z.number() }), c: z.string() });
    const result = schema.safeParse({ a: { b: "x" }, c: 1 });
    expect(result.success).toBe(false);
    if (result.success) return;
    const detail = zodIssueDetail(result.error);
    const parts = detail.split("; ");
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/^a\.b: /);
    expect(parts[1]).toMatch(/^c: /);
  });

  it("gives a root-level issue's message without a path", () => {
    const result = z.string().safeParse(1);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(zodIssueDetail(result.error)).toBe(result.error.issues[0].message);
  });
});
