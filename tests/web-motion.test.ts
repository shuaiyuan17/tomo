import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { awaitingOutput } from "../web/src/chat-rows.js";
import { HistorySkeleton, ThinkingDots } from "../web/src/conversation-rows.js";
import { APPEARED_HOLD_MS, appendedIds, EASE_ENTER, EASE_SOFT, entrance, ENTER_MS, FADE, heldIds, TIP, tipMotion, measureExit, MOTION_MS, motionLoaded, pointerVelocity, popMotion, SPRING } from "../web/src/motion.js";
import { holdFor } from "../web/src/settled-history.js";

describe("motion: where an entrance starts", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("at its end until Motion's features have loaded (nothing would move it on), then at its start", () => {
    expect(entrance({ opacity: 0 })).toBe(false);
    expect(popMotion().initial).toBe(false);
    motionLoaded();
    expect(entrance({ opacity: 0 })).toEqual({ opacity: 0 });
  });
  it("at its end with reduced motion, read each time", () => {
    motionLoaded();
    let reduce = true;
    vi.stubGlobal("matchMedia", () => ({ matches: reduce }));
    expect([entrance("from"), popMotion().initial, tipMotion().initial]).toEqual([false, false, false]);
    reduce = false;
    expect(entrance("from")).toBe("from");
  });
});

describe("motion: what counts as appearing", () => {
  it("only ids appended after the known ones animate; older pages loaded above do not", () => {
    const known = new Set(["c", "d"]);
    expect([...appendedIds(known, ["a", "b", "c", "d", "e", "f"])]).toEqual(["e", "f"]);
    expect([...appendedIds(known, ["c", "d"])]).toEqual([]);
    expect([...appendedIds(new Set(), ["x", "y"])]).toEqual(["x", "y"]);
  });
});

describe("motion: an entrance plays once, to the end", () => {
  const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");

  it("an id stays appeared through the renders that follow at once, for longer than any entrance, then leaves", () => {
    const at = new Map([["a", 1_000], ["b", 1_300]]);
    expect(heldIds(at, 1_350)).toEqual(["a", "b"]);
    expect(heldIds(at, 1_000 + APPEARED_HOLD_MS)).toEqual(["b"]);
    expect(heldIds(at, 1_300 + APPEARED_HOLD_MS)).toEqual([]);
    // Not painted yet (its hold counts from that frame): held however late the frame comes.
    expect(heldIds(new Map([["c", Infinity]]), 1_000_000)).toEqual(["c"]);
    const longest = Math.max(...[...css.matchAll(/--motion-(?:quick|enter|move|grow):\s*(\d+)ms;/g)].map(([, ms]) => Number(ms)));
    expect(APPEARED_HOLD_MS).toBeGreaterThan(longest);
  });

  it("a message goes in among known ones, or after them: new either way; only what is paged in before them is not", () => {
    expect([...appendedIds(new Set(["b", "pending"]), ["a", "b", "phone", "pending", "c"])]).toEqual(["phone", "c"]);
  });

  it("a recorded reply waits for its last block to have come in", () => {
    expect(css).toContain(`--motion-rise: ${ENTER_MS}ms;`);
    const message = (id: string, role: "user" | "assistant", turnId?: string) => ({ id, role, turnId, content: id, timestamp: 1, channel: "web" as const });
    const shown = { messages: [message("a", "user")], nextCursor: null, revision: "r" };
    const next = { ...shown, messages: [...shown.messages, message("b", "assistant", "t1")] };
    const came = new Map([["reply:t1", 1_000]]);
    expect(holdFor(shown, next, came, 1_060)).toBe(ENTER_MS - 60);
    expect(holdFor(shown, next, came, 1_000 + ENTER_MS)).toBeLessThanOrEqual(0);
    expect(holdFor(shown, next, new Map([["reply:t2", 1_000]]), 1_060)).toBe(0);
    // Another transcript, and one that was there already, never wait.
    expect(holdFor({ ...shown, revision: "other" }, next, came, 1_060)).toBe(0);
    expect(holdFor(next, { ...next }, came, 1_060)).toBe(0);
  });
});

describe("motion: the CSS contract", () => {
  const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");

  it("an arriving view or Study page fades in 160 ms, opacity only (no travel, no scale), ending at its natural state", () => {
    expect(css).toContain("--motion-view: 160ms;");
    expect(MOTION_MS.view).toBe(160);
    expect(/@keyframes view-fade \{ from \{ opacity: 0; \} \}/.test(css)).toBe(true);
    const rule = /([^}]*)\{ animation: view-fade var\(--motion-view\) var\(--ease-soft\) backwards; \}/.exec(css);
    expect(rule).not.toBeNull();
    for (const view of ["conversation", "study", "shelf", "home"]) expect(rule![1]).toContain(`[data-arrive="${view}"]`);
    expect(rule![1]).toContain(".view-fade");
  });
  const pkg = readFileSync(new URL("../package.json", import.meta.url), "utf8");

  it("one ease-out token, also the default for every transition", () => {
    const ease = /--ease-soft:\s*([^;]+);/.exec(css)?.[1];
    expect(ease).toMatch(/^cubic-bezier\(/);
    expect(css).toContain(`--default-transition-timing-function: ${ease};`);
    expect(css).toMatch(/--default-transition-duration:\s*120ms;/);
  });

  it("every motion animation takes a shared duration token (120–300 ms) on a shared curve", () => {
    const tokens = new Map([...css.matchAll(/--motion-(quick|enter|rise|move|grow|view):\s*(\d+)ms;/g)].map(([, name, ms]) => [name, Number(ms)]));
    expect([...tokens.keys()].sort()).toEqual(["enter", "grow", "move", "quick", "rise", "view"]);
    for (const ms of tokens.values()) {
      expect(ms).toBeGreaterThanOrEqual(120);
      expect(ms).toBeLessThanOrEqual(300);
    }
    const rules = [...css.matchAll(/animation:\s*[\w-]+\s+var\(--motion-(\w+)\)\s+var\(--ease-(?:soft|enter)\)/g)];
    expect(rules.length).toBeGreaterThan(8);
    for (const [, name] of rules) expect(tokens.has(name)).toBe(true);
    // No entrance, exit or move with a duration of its own, or off the curve.
    expect(css).not.toMatch(/animation:\s*(motion|collapsible|viz)-[\w-]+\s+\d+ms/);
    expect(css).not.toMatch(/animation:\s*(motion|collapsible|viz)-[\w-]+\s+var\(--motion-\w+\)\s+(?!var\(--ease-(?:soft|enter)\))/);
  });

  it("a new bubble's rise is visible: at least 240 ms, at least 10 px, on the gentler entrance curve", () => {
    const enter = Number(/--motion-rise:\s*(\d+)ms;/.exec(css)?.[1]);
    expect(enter).toBeGreaterThanOrEqual(240);
    expect(ENTER_MS).toBe(enter);
    const rise = Number(/@keyframes motion-enter \{ from \{[^}]*translateY\(var\(--motion-enter-y, (\d+)px\)\)/.exec(css)?.[1]);
    expect(rise).toBeGreaterThanOrEqual(10);
    expect(css).toMatch(/\.motion-enter \{ animation: motion-enter var\(--motion-rise\) var\(--ease-enter\) both; \}/);
  });

  it("a new bubble or block only fades and rises: nothing that changes the transcript's height", () => {
    for (const name of ["motion-enter", "motion-fade", "thinking-dot"]) {
      const frames = new RegExp(`@keyframes ${name} \\{(.*)\\}\\s*$`, "m").exec(css)?.[1] ?? "";
      const props = [...frames.matchAll(/([a-z-]+):/g)].map(([, prop]) => prop);
      expect(props.length).toBeGreaterThan(0);
      expect(props.filter((prop) => prop !== "opacity" && prop !== "transform")).toEqual([]);
    }
  });

  it("a placeholder for a wait holds back before it fades in, so a quick load or reply never flashes one", () => {
    expect(css).toMatch(/--motion-wait:\s*300ms;/);
    expect(css).toMatch(/\.motion-wait \{ animation: motion-fade var\(--motion-enter\) var\(--ease-soft\) var\(--motion-wait\) backwards; \}/);
  });

  it("reduced motion switches animations and transitions off", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*, \*::before, \*::after \{[^}]*transition: none !important;[^}]*animation: none !important;/);
  });

  it("Motion is the one animation library: no tw-animate, no framer-motion of its own, no animate-ui (its licence is not MIT)", () => {
    expect(pkg).toMatch(/"motion"\s*:/);
    expect(pkg).not.toMatch(/"(framer-motion|tw-animate-css|animate-ui|@animate-ui\/[\w-]+)"\s*:/);
    expect(css).not.toContain("tw-animate");
  });

  it("Tailwind v4 translate-* / scale-* utilities are not paired with arbitrary transition-[...,transform]", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const root = new URL("../web/src/", import.meta.url);
    const walk = (dir: URL): URL[] => readdirSync(dir).flatMap((name) => {
      const next = new URL(name + (statSync(new URL(name, dir)).isDirectory() ? "/" : ""), dir);
      return next.pathname.endsWith("/") ? walk(next) : /\.(ts|tsx)$/.test(name) ? [next] : [];
    });
    const offenders: string[] = [];
    for (const file of walk(root)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/transition-\[[^\]]*transform[^\]]*\]/.test(line) && /(translate|scale)-/.test(line)) {
          offenders.push(`${file.pathname.split("/web/src/")[1]}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("motion: Motion presets come from the shared tokens", () => {
  const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
  const bezier = (name: string) => /cubic-bezier\(([^)]+)\)/.exec(new RegExp(`--${name}:\\s*([^;]+);`).exec(css)?.[1] ?? "")?.[1]?.split(",").map(Number);

  it("the durations and curves in motion.ts are the --motion-* and --ease-* tokens", () => {
    const tokens = Object.fromEntries([...css.matchAll(/--motion-(quick|enter|rise|move|grow|view|wait):\s*(\d+)ms;/g)].map(([, name, ms]) => [name, Number(ms)]));
    expect(MOTION_MS).toEqual(tokens);
    expect([...EASE_SOFT]).toEqual(bezier("ease-soft"));
    expect([...EASE_ENTER]).toEqual(bezier("ease-enter"));
  });

  it("springs last as long as a token reads, with little bounce; fades ease (no overshoot); closing is quicker", () => {
    const tokens = new Set(Object.values(MOTION_MS).map((ms) => ms / 1000));
    for (const spring of Object.values(SPRING)) {
      expect(spring.type).toBe("spring");
      expect(tokens.has(spring.visualDuration)).toBe(true);
      expect(spring.bounce).toBeGreaterThanOrEqual(0);
      expect(spring.bounce).toBeLessThanOrEqual(0.2);
    }
    expect(FADE.in).toEqual({ type: "tween", duration: MOTION_MS.enter / 1000, ease: EASE_SOFT });
    expect(FADE.out).toEqual({ type: "tween", duration: MOTION_MS.quick / 1000, ease: EASE_SOFT });
  });

  it("overlays are restrained: the opening spring barely overshoots", () => {
    expect(SPRING.pop.bounce).toBeLessThanOrEqual(0.04);
  });

  it("a tooltip has no spring: a tween of 150 ms or less, a 2-4 px shift away from its trigger, out no slower than in", () => {
    for (const leg of [TIP.in, TIP.out]) {
      expect(leg.type).toBe("tween");
      expect(leg.duration).toBeLessThanOrEqual(0.15);
      expect(leg.ease).toEqual(EASE_SOFT);
    }
    expect(TIP.out.duration).toBeLessThanOrEqual(TIP.in.duration);
    expect(TIP.shift).toBeGreaterThanOrEqual(2);
    expect(TIP.shift).toBeLessThanOrEqual(4);
    const tip = tipMotion();
    expect(tip.initial).toEqual({ opacity: 0, "--tip-shift": `${TIP.shift}px` });
    expect(tip.animate).toEqual({ opacity: 1, "--tip-shift": "0px", transition: TIP.in });
    expect(tip.exit).toEqual({ opacity: 0, "--tip-shift": `${TIP.shift}px`, transition: TIP.out });
    // Nothing in it scales or springs.
    expect(JSON.stringify(tip)).not.toMatch(/spring|scale|bounce/);
  });

  it("an overlay springs in (scale on the spring, opacity on a fade) and eases out to where it came from", () => {
    const pop = popMotion(0.95, 6);
    expect(pop.initial).toEqual({ opacity: 0, scale: 0.95, y: 6 });
    expect(pop.animate).toMatchObject({ opacity: 1, scale: 1, y: 0, transition: { default: SPRING.pop, opacity: FADE.in } });
    expect(pop.exit).toMatchObject({ opacity: 0, scale: 0.95, y: 6, transition: { default: FADE.out, opacity: FADE.out } });
  });
});

describe("motion: the speed a drag is let go with", () => {
  it("is the pointer's over its last moves, in px/s", () => {
    const v = pointerVelocity();
    v.add(0, 0, 1_000); v.add(10, 0, 1_016); v.add(20, 5, 1_032); v.add(40, 10, 1_048);
    expect(v.at(1_050)).toEqual({ x: 40 / 0.048, y: 10 / 0.048 });
  });
  it("only the last 100 ms count: a drag that sped up is thrown at its new speed", () => {
    const v = pointerVelocity();
    v.add(0, 0, 0); v.add(1, 0, 500); v.add(2, 0, 1_000); v.add(50, 0, 1_050); v.add(100, 0, 1_100);
    expect(v.at(1_100).x).toBeCloseTo(98 / 0.1, 5);
  });
  it("is zero when the pointer came to rest before it let go, or barely moved", () => {
    const v = pointerVelocity();
    v.add(0, 0, 1_000); v.add(40, 0, 1_016);
    expect(v.at(1_100)).toEqual({ x: 0, y: 0 });
    const still = pointerVelocity();
    still.add(5, 5, 1_000);
    expect(still.at(1_001)).toEqual({ x: 0, y: 0 });
  });
});

describe("motion: progress bars", () => {
  it("ease value and colour changes (context window, plan usage)", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { Progress } = await import("../web/src/components/ui/progress.js");
    const html = renderToStaticMarkup(createElement(Progress, { value: 40, max: 100 }));
    expect(html).toMatch(/data-slot="progress-indicator"[^>]*transition-\[transform,background-color\]/);
  });
});

describe("motion: exits", () => {
  it("a card collapses from its real height", () => {
    const props = new Map<string, string>();
    const el = { offsetHeight: 87, style: { setProperty: (k: string, v: string) => props.set(k, v) } } as unknown as HTMLElement;
    measureExit(el);
    expect(props.get("--motion-exit-from")).toBe("87px");
    expect(readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8")).toMatch(/@keyframes motion-exit \{ from \{[^}]*height: var\(--motion-exit-from/);
  });
});

describe("motion: waiting", () => {
  it("the thinking dots show only while a running turn has shown nothing: no step, no text", () => {
    expect(awaitingOutput(true, 0, 0)).toBe(true);
    expect(awaitingOutput(false, 0, 0)).toBe(false);
    expect(awaitingOutput(true, 1, 0)).toBe(false);
    expect(awaitingOutput(true, 0, 1)).toBe(false);
  });

  it("the dots are for the eye only (the status line speaks), and wait before showing", () => {
    const html = renderToStaticMarkup(createElement(ThinkingDots));
    expect(html).toMatch(/aria-hidden="true"[^>]*class="motion-wait /);
    expect(html.match(/<i><\/i>/g)).toHaveLength(3);
  });

  it("the history skeleton is a status with the opening words for a screen reader, and waits before showing", () => {
    const html = renderToStaticMarkup(createElement(HistorySkeleton, { label: "Opening your conversation…" }));
    expect(html).toMatch(/^<div role="status"[^>]*class="motion-wait /);
    expect(html).toContain('<span class="sr-only">Opening your conversation…</span>');
    expect(html).toMatch(/aria-hidden="true" class="animate-pulse"/);
  });
});

describe("motion: FOUC, CSP and collapsible regressions", () => {
  it("guards dark mode against first-paint light flash via CSS media query and CSP-safe pre-paint script", () => {
    const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
    const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    // Only before the app has set data-theme: then the `dark` class decides (an OS change waits for the theme switch).
    expect(css).toContain(":root:not([data-theme])");
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(existsSync(new URL("../web/public/theme-init.js", import.meta.url))).toBe(true);
  });

  it("keeps Cron confirmation CSP-safe (no modal Radix AlertDialog) and keeps CollapsibleContent free of outer padding/margin", () => {
    const alertDialog = readFileSync(new URL("../web/src/components/ui/alert-dialog.tsx", import.meta.url), "utf8");
    const plan = readFileSync(new URL("../web/src/plan-usage.tsx", import.meta.url), "utf8");
    const ctx = readFileSync(new URL("../web/src/context-page.tsx", import.meta.url), "utf8");
    expect(alertDialog).not.toContain("radix-ui");
    expect(alertDialog).toContain('role="alertdialog"');
    expect(plan).not.toMatch(/<CollapsibleContent[^>]*className="[^"]*\bmt-/);
    expect(ctx).not.toMatch(/<CollapsibleContent[^>]*className="[^"]*\b(pt-|pb-|border-)/);
  });
});

describe("motion: a press (styles.css, data-press)", () => {
  const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
  const token = (name: string) => /^\s*([\d.]+)(ms)?$/.exec(new RegExp(`--${name}:([^;]+);`).exec(css)?.[1] ?? "")?.[1];
  const not = String.raw`:active:not\(:disabled, \[aria-disabled="true"\], \[data-disabled\], :has\(\[data-press\]:active\)\)`;

  it("its numbers are tokens: small controls give a little, icon-only ones a little more, cards less; restrained", () => {
    const control = Number(token("press-scale")), icon = Number(token("press-scale-icon")), card = Number(token("press-scale-card"));
    expect(control).toBeGreaterThanOrEqual(0.96); expect(control).toBeLessThan(1);
    expect(icon).toBeGreaterThanOrEqual(0.92); expect(icon).toBeLessThan(control);
    expect(card).toBeGreaterThan(control); expect(card).toBeLessThan(1);
  });

  it("goes down quicker than the shortest motion token, and comes back on --motion-quick and --ease-soft", () => {
    const press = Number(token("motion-press"));
    expect(press).toBeGreaterThanOrEqual(50);
    expect(press).toBeLessThan(MOTION_MS.quick);
    expect(css).toMatch(new RegExp(String.raw`\[data-press\]${not} \{ transition-duration: var\(--motion-press\); \}`));
    expect(css).toMatch(/:is\(\[data-press="control"\], \[data-press="icon"\], \[data-press="card"\]\) \{ --tw-duration: var\(--motion-quick\); --tw-ease: var\(--ease-soft\); \}/);
  });

  it("scales only without reduced motion, and never a row: a row takes a deeper tint, which stays under reduced motion", () => {
    const motionOk = /@media \(prefers-reduced-motion: no-preference\) \{([^@]*?)\n\}/.exec(css)?.[1] ?? "";
    for (const [kind, name] of [["control", "press-scale"], ["icon", "press-scale-icon"], ["card", "press-scale-card"]]) {
      expect(motionOk).toMatch(new RegExp(String.raw`\[data-press="${kind}"\]${not} \{ scale: var\(--${name}\);`));
    }
    // Every scale of a press is inside that block.
    expect(css.match(/scale: var\(--press-scale/g)).toHaveLength(3);
    expect(motionOk).not.toContain('data-press="row"');
    expect(css).toMatch(new RegExp(String.raw`\[data-press="row"\]${not} \{\s*background-image: linear-gradient\(`));
    // Under reduced motion what would have scaled dims instead, at once.
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{\n\s*:is\(\[data-press="control"\], \[data-press="icon"\], \[data-press="card"\]\)([^\n]*)\n\}/.exec(css)?.[1] ?? "";
    expect(reduced).toMatch(/\{ opacity: var\(--press-dim\); \}$/);
    expect(Number(token("press-dim"))).toBeGreaterThanOrEqual(0.7);
    // A card that lifts on hover settles back while pressed.
    expect(motionOk).toMatch(/scale: var\(--press-scale-card\); --lift: 0px;/);
  });

  it("the browser's grey tap box is off; the caret and native controls take the palette", () => {
    expect(css).toMatch(/html \{ -webkit-tap-highlight-color: transparent; \}/);
    expect(css).toMatch(/input, textarea, \[contenteditable\] \{ caret-color: var\(--primary\); \}/);
    expect(css).toMatch(/:root \{ accent-color: var\(--primary\); \}/);
  });

  it("a Button says how it answers from its size: a text link nothing, a row passes its own", async () => {
    const { Button } = await import("../web/src/components/ui/button.js");
    const html = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(Button, props, "x"));
    expect(html({})).toContain('data-press="control"');
    expect(html({ size: "sm" })).toContain('data-press="control"');
    for (const size of ["icon", "icon-xs", "icon-sm", "icon-lg"]) expect(html({ size })).toContain('data-press="icon"');
    expect(html({ variant: "link" })).not.toContain("data-press");
    expect(html({ variant: "ghost", "data-press": "row" })).toContain('data-press="row"');
  });

  it("one press layer: no control keeps an active:scale of its own", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const root = new URL("../web/src/", import.meta.url);
    const walk = (dir: URL): URL[] => readdirSync(dir).flatMap((name) => {
      const next = new URL(name + (statSync(new URL(name, dir)).isDirectory() ? "/" : ""), dir);
      return next.pathname.endsWith("/") ? walk(next) : /\.(ts|tsx)$/.test(name) ? [next] : [];
    });
    const offenders = walk(root).filter((file) => !file.pathname.endsWith("message-actions.tsx") && /\bactive:scale-/.test(readFileSync(file, "utf8")));
    expect(offenders.map((file) => file.pathname.split("/web/src/")[1])).toEqual([]);
  });
});
