import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebBootstrap } from "../web/src/api.js";
import { SelectionPill } from "../web/src/components/ui/selection-pill.js";
import { Sidebar } from "../web/src/sidebar.js";
import { SPRING } from "../web/src/motion.js";
import * as features from "../web/src/motion-features.js";

/** The sidebar as rendered on the first paint (before Motion's features have loaded). */
function sidebar(view: "conversation" | "study", theme: "system" | "light" | "dark", phone = false): string {
  return renderToStaticMarkup(createElement(Sidebar, {
    sidebarRef: null, view, onNavigate: () => {}, drawer: false, phone, inert: false, sessions: [], ownerId: null,
    onSelect: () => {}, closeDrawer: () => {}, theme, onTheme: () => {},
    web: { bootstrap: undefined, refreshBootstrap: async () => ({}) as WebBootstrap, compact: undefined, tasks: [], connection: "live", rateLimit: undefined },
  }));
}
const pills = (html: string) => html.match(/<span[^>]*data-slot="selection-pill"[^>]*>/g) ?? [];

describe("selection highlights are one shared element each", () => {
  it("the sidebar renders one highlight in the current place's row and one thumb on the theme, both decorative", () => {
    const html = sidebar("study", "dark");
    expect(pills(html)).toHaveLength(2);
    // Inside the current row (its first child, behind the label), not on the row itself.
    expect(html).toMatch(/aria-current="page"[^>]*><span[^>]*data-slot="selection-pill"[^>]*><\/span><svg[^>]*>(?:(?!<\/svg>).)*<\/svg><span[^>]*>The Study<\/span>/);
    expect(html).toMatch(/aria-label="Dark theme"[^>]*><span[^>]*data-slot="selection-pill"/);
    for (const pill of pills(html)) {
      expect(pill).toContain('aria-hidden="true"');
      expect(pill).toContain("pointer-events-none");
    }
    // The row's own fill gave way to the pill (two fills would stack while it glides).
    expect(html).not.toContain("aria-[current=page]:bg-foreground/[0.08]");
    expect(html).not.toContain("data-[state=on]:bg-card");
  });

  it("the highlight follows the place and the theme picked", () => {
    const html = sidebar("conversation", "light");
    expect(html).toMatch(/aria-current="page"[^>]*><span[^>]*data-slot="selection-pill"[^>]*><\/span><svg[^>]*>(?:(?!<\/svg>).)*<\/svg><span[^>]*>Conversation<\/span>/);
    expect(html).toMatch(/aria-label="Light theme"[^>]*><span[^>]*data-slot="selection-pill"/);
    expect(html).not.toMatch(/aria-label="Dark theme"[^>]*><span[^>]*data-slot="selection-pill"/);
  });

  it("keeps its corners in `style` (Motion corrects them while it scales), per corner when only a group's ends are round", () => {
    expect(pills(sidebar("study", "dark"))[0]).toContain("border-radius:12px");
    // The theme thumb's corners follow the phone's larger toggle.
    expect(pills(sidebar("study", "dark"))[1]).toContain("border-radius:9px");
    expect(pills(sidebar("study", "dark", true))[1]).toContain("border-radius:11px");
    const ends = renderToStaticMarkup(createElement(SelectionPill, { layoutId: "x", selected: "7", radius: { topLeft: 9, bottomLeft: 9, topRight: 0, bottomRight: 0 } }));
    expect(ends).toContain("border-top-left-radius:9px;border-top-right-radius:0px;border-bottom-right-radius:0px;border-bottom-left-radius:9px");
  });

  it("glides with the restrained spring (next to no overshoot) and loads layout animation after the first paint", () => {
    expect(SPRING.glide.bounce).toBeLessThanOrEqual(0.15);
    // The one lazy features chunk carries layout animation: no view needs to fetch it on its own.
    expect(Object.keys(features)).toEqual(["domLayout"]);
    expect(features.domLayout).toHaveProperty("layout");
    expect(features.domLayout).toHaveProperty("renderer");
  });
});
