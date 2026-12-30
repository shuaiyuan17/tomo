// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PullRequestRow, pullRequestLabel } from "../web/src/pull-requests.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { SUBSESSIONS_PULL_REQUESTS_REFRESH_MS, subsessionsRefreshMs } from "../web/src/subsessions.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebPullRequest, WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The pull requests a sub-session opened: a few characters in its row's small line, and a chip for each in one row of its opened view (web/src/pull-requests.tsx).
const pr = (number: number, over: Partial<WebPullRequest> = {}): WebPullRequest => ({ url: `https://github.com/acme/app/pull/${number}`, provider: "github", number, ...over });
const mr = (number: number, over: Partial<WebPullRequest> = {}): WebPullRequest => ({ url: `https://gitlab.com/acme/app/-/merge_requests/${number}`, provider: "gitlab", number, ...over });
const task = (pullRequests?: WebPullRequest[], over: Partial<WebSubsession> = {}): WebSubsession => ({ id: "s3", title: "Ship it", status: "active", working: false,
  createdAt: 1, lastActivityAt: 1, activeMs: 0, revision: 1, writable: true, ...(pullRequests ? { pullRequests } : {}), ...over });

let host: HTMLElement;
let root: Root;
beforeEach(async () => { await i18n.changeLanguage("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (node: React.ReactNode) => act(() => root.render(node));
const links = () => [...host.querySelectorAll("a")];

describe("what a pull request is called", () => {
  it.each<[WebPullRequest, string]>([
    [pr(12), "Pull request #12"],
    [pr(12, { state: "open", ci: "passed" }), "Pull request #12, open, CI passed"],
    [pr(12, { state: "open", ci: "running" }), "Pull request #12, open, CI running"],
    [mr(34, { state: "open", ci: "failed" }), "Merge request !34, open, CI failed"],
    [pr(12, { state: "open" }), "Pull request #12, open"],
    [pr(12, { state: "draft", ci: "failed" }), "Pull request #12, draft"],
    [pr(12, { state: "merged" }), "Pull request #12, merged"],
    [mr(34, { state: "closed" }), "Merge request !34, closed"],
    // A newer daemon's word this page does not know.
    [pr(12, { state: "queued" as never }), "Pull request #12"],
  ])("%j", (one, label) => { expect(pullRequestLabel(one)).toBe(label); });
});

describe("a row's requests", () => {
  const summary = () => host.querySelector<HTMLElement>("[data-testid=pull-request-summary]");
  const seen = (el: HTMLElement) => [...el.querySelectorAll("[aria-hidden=true]")].map((part) => part.textContent).join("");

  it("one is its number, its state's shape and its checks, in the row's small line, and in words for a screen reader (the row's card has them for the eye)", () => {
    render(<SubsessionCard task={task([pr(7, { state: "open", ci: "running" })])} onOpen={() => {}} />);
    const one = summary()!;
    expect(seen(one)).toBe("#7");
    expect(one.hasAttribute("title")).toBe(false);
    expect(one.querySelector(".sr-only")!.textContent).toBe("Pull request #7, open, CI running");
    expect(one.querySelector("[data-ci]")!.getAttribute("data-ci")).toBe("running");
    // In the small line, between what the row says and its id: the row keeps its two lines.
    expect(one.previousElementSibling).toBe(host.querySelector("[data-row-meta]"));
    expect(one.nextElementSibling).toBe(host.querySelector("[data-subsession-id]"));
    // Text in the row's button, which opens the row: a link in a button is no link to a screen reader.
    expect(one.closest("button")).not.toBeNull();
    expect(links()).toHaveLength(0);
    // A draft's checks are its author's business.
    render(<SubsessionCard task={task([mr(3, { state: "draft", ci: "failed" })])} onOpen={() => {}} />);
    expect(seen(summary()!)).toBe("!3");
    expect(summary()!.querySelector("[data-ci]")).toBeNull();
  });

  it.each<[string, WebPullRequest[], string, string | null]>([
    ["one failed", [pr(1, { state: "open", ci: "passed" }), pr(2, { state: "open", ci: "failed" }), pr(3, { state: "open", ci: "running" })], "3 pull requests, CI failed", "failed"],
    ["one still running", [pr(1, { state: "open", ci: "passed" }), pr(2, { state: "open", ci: "running" }), pr(3, { state: "merged" })], "3 pull requests, CI running", "running"],
    ["every open one passed", [pr(1, { state: "open", ci: "passed" }), pr(2, { state: "merged" })], "2 pull requests, CI passed", "passed"],
    ["one open with checks not known", [pr(1, { state: "open", ci: "passed" }), pr(2, { state: "open" })], "2 pull requests", null],
    ["none open", [pr(1, { state: "merged" }), pr(2, { state: "merged" })], "2 pull requests", null],
  ])("several are a count, with what their checks come to: %s", (_name, list, said, ci) => {
    render(<SubsessionCard task={task(list)} onOpen={() => {}} />);
    expect(seen(summary()!)).toBe(String(list.length));
    expect(summary()!.querySelector(".sr-only")!.textContent).toBe(said);
    expect(summary()!.querySelector("[data-ci]")?.getAttribute("data-ci") ?? null).toBe(ci);
  });

  it("all merged, the count has the merged shape; otherwise the plain one", () => {
    const shape = (list: WebPullRequest[]) => { render(<SubsessionCard task={task(list)} onOpen={() => {}} />); return summary()!.querySelector("svg")!.innerHTML; };
    expect(shape([pr(1, { state: "merged" }), pr(2, { state: "merged" })])).toBe(shape([pr(1, { state: "merged" })]));
    expect(shape([pr(1, { state: "merged" }), pr(2, { state: "open" })])).toBe(shape([pr(1, { state: "open" })]));
  });

  it("reads in Chinese too", async () => {
    await i18n.changeLanguage("zh-Hans");
    render(<SubsessionCard task={task([pr(1, { state: "open", ci: "failed" }), pr(2, { state: "merged" })])} onOpen={() => {}} />);
    expect(summary()!.querySelector(".sr-only")!.textContent).toBe("2 个 PR，CI 失败");
  });

  it("a task with none has nothing there, and a link that is not one is not counted", () => {
    render(<SubsessionCard task={task()} onOpen={() => {}} />);
    expect(summary()).toBeNull();
    render(<SubsessionCard task={task([pr(1, { url: "javascript:alert(1)" })])} onOpen={() => {}} />);
    expect(summary()).toBeNull();
    render(<SubsessionCard task={task([pr(1, { url: "javascript:alert(1)" }), pr(2, { state: "merged" })])} onOpen={() => {}} />);
    expect(seen(summary()!)).toBe("#2");
  });
});

describe("an opened task's row of them", () => {
  it("has a chip for each, a link in a new tab: the number, with its state, title as plain text and lines in its name", () => {
    render(<PullRequestRow list={[pr(1, { state: "open", ci: "failed", title: "<b>Add</b> **it**", additions: 1234, deletions: 5 }), pr(2, { state: "draft", ci: "passed", title: "Two" }), mr(3), pr(4, { state: "merged" })]} />);
    act(() => host.querySelector("button")!.click());
    expect(host.querySelectorAll("ul")).toHaveLength(1);
    expect(host.querySelector("ul")!.className).toContain("flex-wrap");
    expect(links().map((a) => a.querySelector("span")!.textContent)).toEqual(["#1", "#2", "!3", "#4"]);
    expect(links().map((a) => a.getAttribute("aria-label"))).toEqual(["Pull request #1, open, CI failed: <b>Add</b> **it**, +1,234 −5", "Pull request #2, draft: Two", "Merge request !3", "Pull request #4, merged"]);
    expect(links().map((a) => a.title)).toEqual(links().map((a) => a.getAttribute("aria-label")));
    expect(host.querySelector("b, strong")).toBeNull();
    expect(links().map((a) => a.target)).toEqual(["_blank", "_blank", "_blank", "_blank"]);
    expect(links().map((a) => a.rel)).toEqual(Array(4).fill("noopener noreferrer"));
    // Each state has a shape of its own, a draft's checks are not shown.
    expect(new Set(links().map((a) => a.querySelector("svg")!.innerHTML)).size).toBe(3);
    expect(links().map((a) => a.querySelector("[data-ci]")?.getAttribute("data-ci") ?? null)).toEqual(["failed", null, null, null]);
  });
  it("on a touch screen, where nothing hovers, a chip carries what it is called (its project when the title is not known)", () => {
    render(<PullRequestRow list={[pr(1, { title: "Add it" }), mr(3)]} />);
    const titles = [...host.querySelectorAll<HTMLElement>("[data-pull-request-title]")];
    expect(titles.map((el) => el.textContent)).toEqual(["Add it", "acme/app"]);
    for (const el of titles) { expect(el.className).toContain("hidden"); expect(el.className).toContain("pointer-coarse:inline-block"); expect(el.className).toContain("truncate"); }
  });
  it("more than three are one line that does not wrap: two of them, those still going on, then the newest, without titles; the button has them all in their own order, and folds them again", () => {
    const many = [pr(1, { state: "open", title: "One" }), pr(2, { state: "merged" }), pr(3, { state: "merged" }), pr(4, { state: "closed" }), pr(5, { state: "draft" }), pr(6, { state: "merged" })];
    const numbers = () => links().map((a) => a.querySelector("span")!.textContent);
    const button = () => host.querySelector("button")!;
    render(<PullRequestRow list={many} />);
    expect(numbers()).toEqual(["#5", "#1"]);
    expect(host.querySelector("ul")!.className).toContain("flex-nowrap");
    expect(host.querySelector("[data-pull-request-title]")!.className).not.toContain("inline-block");
    expect([button().textContent, button().getAttribute("aria-label"), button().getAttribute("aria-expanded")]).toEqual(["+4", "Show all (6)", "false"]);
    act(() => button().click());
    expect(numbers()).toEqual(["#1", "#2", "#3", "#4", "#5", "#6"]);
    expect(host.querySelector("ul")!.className).toContain("overflow-y-auto");
    expect(host.querySelector("[data-pull-request-title]")!.className).toContain("pointer-coarse:inline-block");
    expect(button().getAttribute("aria-expanded")).toBe("true");
    act(() => button().click());
    expect(numbers()).toEqual(["#5", "#1"]);
    render(<PullRequestRow list={many.map((each) => each.number === 1 ? { ...each, state: "merged" as const } : each)} />);
    expect(numbers()).toEqual(["#5", "#6"]);
    // Three have no button.
    render(<PullRequestRow list={many.slice(0, 3)} />);
    expect(numbers()).toEqual(["#1", "#2", "#3"]);
    expect(host.querySelector("button")).toBeNull();
  });
  it("is not there without any", () => {
    render(<PullRequestRow list={undefined} />);
    expect(host.innerHTML).toBe("");
  });
});

describe("reading the list again", () => {
  it("goes on while a pull request may still change, and stops after", () => {
    const list = (...prs: WebPullRequest[]) => subsessionsRefreshMs({ available: true, tasks: [task(prs, { status: "finished" })] });
    expect(list(pr(1, { state: "open" }))).toBe(SUBSESSIONS_PULL_REQUESTS_REFRESH_MS);
    expect(list(pr(1))).toBe(SUBSESSIONS_PULL_REQUESTS_REFRESH_MS);
    expect(list(pr(1, { state: "merged" }), pr(2, { state: "closed" }))).toBeUndefined();
    expect(list()).toBeUndefined();
  });
});
