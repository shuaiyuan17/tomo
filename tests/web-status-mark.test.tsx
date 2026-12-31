import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StatusMark, subsessionMark, taskMark, type MarkStatus } from "../web/src/status-mark.js";
import { subsessionState, subsessionStateLabel } from "../web/src/subsessions.js";
import type { WebSubsession } from "../src/web/protocol.js";

const ALL: MarkStatus[] = ["running", "active", "queued", "waiting", "needsYou", "done", "failed", "stopped"];
const html = (status: MarkStatus) => renderToStaticMarkup(createElement(StatusMark, { status }));
/** What is drawn, with every colour taken out: two marks alike here differ by colour alone. */
const shape = (status: MarkStatus) => html(status).replace(/data-status-mark="[^"]*"/, "")
  .replace(/\b(?:text|bg|border)-(?:primary|warn|destructive|muted-foreground)\b/g, "").replace(/(?:fill|stroke)="[^"]*"/g, "").replace(/\s+/g, " ");

describe("the Tasks rail's state marks", () => {
  it("each state is drawn in a shape of its own, not told apart by colour alone", () => {
    expect(new Set(ALL.map(shape)).size).toBe(ALL.length);
  });

  it("the marks are one family: a ring of one size and one stroke, only the one that asks the owner filled", () => {
    for (const status of ALL.filter((s) => s !== "needsYou")) {
      const drawn = html(status);
      expect(drawn, status).toContain('class="relative block size-3.5');
      expect([...drawn.matchAll(/<svg viewBox="([^"]*)"[^>]*stroke-width="([^"]*)"/g)].map(([, box, stroke]) => `${box} ${stroke}`), status).toEqual(["0 0 16 16 1.5"]);
      expect(drawn, status).toContain('<circle cx="8" cy="8" r="6.25"');
      expect(drawn, status).not.toContain('fill="currentColor"');
    }
    expect(html("needsYou")).toContain('fill="currentColor"');
    expect(html("needsYou")).toContain('class="size-3.5');
  });

  it("at work with a plan, the ring is drawn as far round as the plan has got; no other state shows it", () => {
    const withPlan = (status: MarkStatus, done: number) => renderToStaticMarkup(createElement(StatusMark, { status, progress: { done, total: 5 } }));
    expect(withPlan("running", 3)).toContain('stroke-dasharray="60 100"');
    expect(withPlan("running", 3)).toContain('data-progress="3/5"');
    // Nothing done yet: no arc at all (a round cap draws a dot even at length 0, which reads as some done).
    for (const status of ["running", "active"] as const) {
      expect(withPlan(status, 0)).not.toContain("stroke-dasharray");
      expect(withPlan(status, 0)).toContain('data-progress="0/5"');
    }
    for (const status of ALL.filter((s) => s !== "running" && s !== "active")) expect(withPlan(status, 3)).toBe(html(status));
  });

  it("a mark is decoration: hidden from screen readers, with no name of its own", () => {
    for (const status of ALL) {
      expect(html(status)).toMatch(/^<span aria-hidden="true" data-status-mark="/);
      expect(html(status)).not.toMatch(/aria-label|role=|<title/);
    }
  });

  it("a task's mark follows its state; one that ended while its work runs on is running", () => {
    expect(taskMark("running")).toBe("running");
    expect(taskMark("completed")).toBe("done");
    expect(taskMark("failed")).toBe("failed");
    expect(taskMark("stopped")).toBe("stopped");
    expect(taskMark("ended")).toBe("stopped");
    expect(taskMark("completed", true)).toBe("running");
  });

  it("every sub-session state has a mark and a name in words; asking the owner is one mark, working another", () => {
    const base = { working: false } as Pick<WebSubsession, "status" | "working" | "waitingOn" | "background" | "ownerAction">;
    const cases: [Partial<WebSubsession>, MarkStatus, string][] = [
      [{ status: "active", working: true }, "running", "Working"],
      [{ status: "active", working: true, waitingForMemory: true }, "waiting", "Waiting for memory"],
      [{ status: "waiting", waitingOn: "external", background: true }, "running", "Waiting on background work"],
      [{ status: "active" }, "active", "Active"],
      [{ status: "queued" }, "queued", "Queued"],
      [{ status: "waiting", waitingOn: "owner" }, "needsYou", "Waiting for you"],
      [{ status: "finished", ownerAction: "Merge it" }, "needsYou", "Needs you"],
      [{ status: "waiting", waitingOn: "external" }, "waiting", "Waiting"],
      [{ status: "finished" }, "done", "Done"],
      [{ status: "cancelled" }, "stopped", "Cancelled"],
      [{ status: "failed" }, "failed", "Failed"],
    ];
    for (const [fields, mark, words] of cases) {
      const task = { ...base, ...fields } as typeof base;
      expect(subsessionMark(subsessionState(task))).toBe(mark);
      expect(subsessionStateLabel(task)).toBe(words);
    }
  });

  it("only the running mark moves: a loop on its halo, which is still there when motion is off", () => {
    const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
    expect(ALL.filter((status) => html(status).includes("status-breathe"))).toEqual(["running"]);
    // The dot is 6 px in both states at work. The halo rests half a pixel inside the ring's inner edge (6 + 2 × 1.3 = 8.6 px, the edge at 9.6) and breathes inwards, so it never touches the ring.
    for (const status of ["running", "active"] as const) expect(html(status)).toContain("size-1.5");
    expect(html("running")).toContain("[--halo:-1.3px] [--halo-swell:0.84]");
    expect(css).toMatch(/50% \{ transform: scale\(var\(--halo-swell, 1\.35\)\);/);
    expect(/\.status-breathe::after \{([^}]*)\}/.exec(css)?.[1]).toMatch(/inset: var\(--halo, -3px\);/);
    expect(css).toMatch(/--animate-breathe: status-breathe 2s ease-in-out infinite;/);
    // The halo's resting look is set on the rule itself, so `animation: none` leaves it drawn.
    const rule = /\.status-breathe::after \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/opacity: 0\.3;/);
    expect(rule).toMatch(/animation: var\(--animate-breathe\);/);
    // Only opacity and transform move, so the loop never lays the row out again.
    const frames = /@keyframes status-breathe \{(.*)\}\s*$/m.exec(css)?.[1] ?? "";
    expect([...frames.matchAll(/([a-z-]+):/g)].map(([, prop]) => prop).filter((prop) => prop !== "opacity" && prop !== "transform")).toEqual([]);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{[^}]*animation: none !important;/);
  });
});
