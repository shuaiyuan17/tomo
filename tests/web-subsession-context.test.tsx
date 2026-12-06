import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextLine, SubsessionView } from "../web/src/subsession-view.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebSubsession } from "../src/web/protocol.js";

// An opened task says how full its context window is ("222k / 1M" over a thin bar) and when it was last compacted.
describe("a task's context usage in its opened view", () => {
  const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s3", title: "Read a README", status: "active", working: true,
    model: "claude-opus-5-5", createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });

  it("shows used / window with a progress bar in the task's header", async () => {
    await i18n.changeLanguage("en");
    const view = renderToStaticMarkup(<SubsessionView summary={task({ context: { used: 222_000, max: 1_000_000 } })} revision={1} onBack={() => {}} />);
    expect(view).toContain('data-testid="subsession-context"');
    expect(view).toContain("222k / 1M");
    expect(view).toContain('role="progressbar"');
    expect(view).toContain('aria-valuemax="1000000"');
    expect(view).toContain('aria-valuenow="222000"');
  });

  it("shows nothing when the server sends no reading (an older one, a task that has not run)", () => {
    const view = renderToStaticMarkup(<SubsessionView summary={task()} revision={1} onBack={() => {}} />);
    expect(view).not.toContain("subsession-context");
    expect(view).not.toContain('role="progressbar"');
  });

  it("shows the count without a bar when the window is not known, and never a bar past full", () => {
    const alone = renderToStaticMarkup(<ContextLine context={{ used: 222_000 }} />);
    expect(alone).toContain(">222k<");
    expect(alone).not.toContain('role="progressbar"');
    const over = renderToStaticMarkup(<ContextLine context={{ used: 210_000, max: 200_000 }} />);
    expect(over).toContain("210k / 200k");
    expect(over).toContain('aria-valuenow="200000"');
  });

  it("says the last compaction's before → after, in the owner's language", async () => {
    await i18n.changeLanguage("zh-Hans");
    const one = renderToStaticMarkup(<ContextLine context={{ used: 42_000, max: 1_000_000 }} compactions={[{ at: Date.UTC(2026, 11, 5, 10), by: "auto", before: 222_000, after: 42_000 }]} />);
    expect(one).toContain("压缩过：222k → 42k");
    expect(one).toContain("42k / 1M");
    // The newest one only, and no bar without a reading.
    const many = renderToStaticMarkup(<ContextLine context={undefined} compactions={[
      { at: Date.UTC(2026, 11, 5, 9), by: "auto", before: 368_000, after: 40_000 }, { at: Date.UTC(2026, 11, 5, 10), by: "main", before: 222_000 }]} />);
    expect(many).toContain("压缩过：222k<");
    expect(many).not.toContain("368k");
    expect(many).not.toContain('role="progressbar"');
    await i18n.changeLanguage("en");
    expect(renderToStaticMarkup(<ContextLine context={undefined} compactions={[{ at: Date.UTC(2026, 11, 5, 10), by: "limit" }]} />)).toContain(">Compacted<");
    expect(renderToStaticMarkup(<ContextLine context={undefined} />)).toBe("");
  });
});
