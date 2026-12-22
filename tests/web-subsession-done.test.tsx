// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { WebSubsession } from "../src/web/protocol.js";

const read = vi.hoisted(() => ({ detail: undefined as unknown }));
vi.mock("../web/src/api.js", async (original) => ({ ...await original<typeof import("../web/src/api.js")>(), api: async () => read.detail }));
import { SubsessionView } from "../web/src/subsession-view.js";
import { i18n } from "../web/src/i18n/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Whether the Done button is offered on an opened sub-session (the same as `/s <id> done <report>`).
// Pressing it, and what it clears, is covered end to end in tests/e2e/subsessions-panel.e2e.ts.
describe("sub-session Done", () => {
  const task = (over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s3", title: "Ship it", status: "finished", working: false,
    createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...over });
  const render = async (summary: WebSubsession, done?: (id: string, report: number) => Promise<WebSubsession>) => {
    read.detail = { ...summary, brief: "Ship it.", conversation: [], report: "Shipped.", reportRound: 2, reportAfter: 0 };
    const host = document.createElement("div"), root = createRoot(host);
    await act(async () => { root.render(<SubsessionView summary={summary} revision={1} onBack={() => {}} {...(done ? { done } : {})} />); });
    const html = host.innerHTML;
    act(() => root.unmount());
    expect(html).toContain("subsession-history");
    return html;
  };
  const done = async () => task();

  it("is offered on a task whose report asks the owner something, and only with a way to send it", async () => {
    await i18n.changeLanguage("en");
    const needsYou = task({ ownerAction: "Merge PR #3", reportSeq: 2 });
    expect(await render(needsYou, done)).toContain(">Done</button>");
    expect(await render(needsYou)).not.toContain(">Done</button>");
  });

  it("is not offered on any other task, nor without the report it would answer", async () => {
    for (const shown of [task(), task({ status: "waiting", waitingOn: "owner" }), task({ status: "active" }), task({ ownerAction: "Merge PR #3" })])
      expect(await render(shown, done)).not.toContain(">Done</button>");
  });
});
