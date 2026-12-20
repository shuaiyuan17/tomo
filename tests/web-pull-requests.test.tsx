// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHIPS_SHOWN, PullRequestRow, pullRequestLabel, shownPullRequests } from "../web/src/pull-requests.js";
import { SubsessionCard } from "../web/src/tasks-panel.js";
import { SUBSESSIONS_PULL_REQUESTS_REFRESH_MS, subsessionsRefreshMs } from "../web/src/subsessions.js";
import { i18n } from "../web/src/i18n/index.js";
import type { WebPullRequest, WebSubsession } from "../src/web/protocol.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The pull requests a sub-session opened: chips on its row, and all of them in one row of its opened view (web/src/pull-requests.tsx).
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

describe("a row's chips", () => {
  it("link to the request in a new tab, and say their state in words and by shape", () => {
    render(<SubsessionCard task={task([pr(1, { state: "open", ci: "passed" }), pr(2, { state: "open", ci: "running" }), mr(3, { state: "merged" })])} onOpen={() => {}} />);
    expect(links().map((a) => [a.textContent, a.getAttribute("aria-label"), a.title, a.href, a.target, a.rel])).toEqual([
      ["#1", "Pull request #1, open, CI passed", "Pull request #1, open, CI passed", pr(1).url, "_blank", "noopener noreferrer"],
      ["#2", "Pull request #2, open, CI running", "Pull request #2, open, CI running", pr(2).url, "_blank", "noopener noreferrer"],
      ["!3", "Merge request !3, merged", "Merge request !3, merged", mr(3).url, "_blank", "noopener noreferrer"]]);
    expect(links().map((a) => a.querySelector("[data-ci]")?.getAttribute("data-ci") ?? null)).toEqual(["passed", "running", null]);
    const shapes = links().map((a) => a.querySelector("svg")!.innerHTML);
    expect(shapes[0]).toBe(shapes[1]);
    expect(shapes[2]).not.toBe(shapes[0]);
    // A link in a button is no link to a screen reader.
    expect(host.querySelector("button a")).toBeNull();
  });

  it("each state has a shape of its own", () => {
    const states = ["open", "draft", "merged", "closed"] as const;
    const shapes = states.map((state) => { render(<SubsessionCard task={task([pr(1, { state })])} onOpen={() => {}} />); return links()[0].querySelector("svg")!.innerHTML; });
    expect(new Set(shapes).size).toBe(states.length);
  });

  it("a click on one does not open the row; a click beside them does, as on the rest of the row", () => {
    const onOpen = vi.fn();
    render(<SubsessionCard task={task([pr(1)])} onOpen={onOpen} />);
    const link = links()[0];
    link.addEventListener("click", (event) => event.preventDefault());
    act(() => link.click());
    expect(onOpen).not.toHaveBeenCalled();
    act(() => (host.querySelector("[data-testid=pull-request-chips]") as HTMLElement).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
    act(() => host.querySelector("button")!.click());
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("at most three, then a count; those still open come first, in the order they were opened", () => {
    const five = [pr(1, { state: "open" }), pr(2, { state: "merged" }), pr(3, { state: "merged" }), pr(4, { state: "closed" }), pr(5, { state: "draft" })];
    render(<SubsessionCard task={task(five)} onOpen={() => {}} />);
    expect(links().map((a) => a.textContent)).toEqual(["#1", "#4", "#5"]);
    const more = host.querySelector("[data-testid=pull-requests-more]")!;
    expect(more.textContent).toContain("+2");
    expect(more.getAttribute("title")).toBe("2 more pull requests");
    expect(shownPullRequests(five.slice(0, CHIPS_SHOWN)).more).toBe(0);
    render(<SubsessionCard task={task(five.slice(0, 3))} onOpen={() => {}} />);
    expect(links()).toHaveLength(3);
    expect(host.querySelector("[data-testid=pull-requests-more]")).toBeNull();
  });

  it("a task with none has no line for them, and a link that is not one is not shown", () => {
    render(<SubsessionCard task={task()} onOpen={() => {}} />);
    expect(host.querySelector("[data-testid=pull-request-chips]")).toBeNull();
    render(<SubsessionCard task={task([pr(1, { url: "javascript:alert(1)" })])} onOpen={() => {}} />);
    expect(links()).toHaveLength(0);
  });
});

describe("an opened task's row of them", () => {
  it("has a chip for each, past the three its list row shows: the number, with its state, title as plain text and lines in its name", () => {
    render(<PullRequestRow list={[pr(1, { state: "open", ci: "failed", title: "<b>Add</b> **it**", additions: 1234, deletions: 5 }), pr(2, { state: "draft", ci: "passed", title: "Two" }), mr(3), pr(4, { state: "merged" })]} />);
    expect(host.querySelectorAll("ul")).toHaveLength(1);
    expect(host.querySelector("ul")!.className).toContain("flex-wrap");
    expect(links().map((a) => a.querySelector("span")!.textContent)).toEqual(["#1", "#2", "!3", "#4"]);
    expect(links().map((a) => a.getAttribute("aria-label"))).toEqual(["Pull request #1, open, CI failed: <b>Add</b> **it**, +1,234 −5", "Pull request #2, draft: Two", "Merge request !3", "Pull request #4, merged"]);
    expect(links().map((a) => a.title)).toEqual(links().map((a) => a.getAttribute("aria-label")));
    expect(host.querySelector("b, strong")).toBeNull();
    expect(links().map((a) => a.target)).toEqual(["_blank", "_blank", "_blank", "_blank"]);
    expect(host.querySelector("[data-testid=pull-requests-more]")).toBeNull();
  });
  it("on a touch screen, where nothing hovers, a chip carries what it is called (its project when the title is not known)", () => {
    render(<PullRequestRow list={[pr(1, { title: "Add it" }), mr(3)]} />);
    const titles = [...host.querySelectorAll<HTMLElement>("[data-pull-request-title]")];
    expect(titles.map((el) => el.textContent)).toEqual(["Add it", "acme/app"]);
    for (const el of titles) { expect(el.className).toContain("hidden"); expect(el.className).toContain("pointer-coarse:inline-block"); expect(el.className).toContain("truncate"); }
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
