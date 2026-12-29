import { Check, ChevronUp, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, X } from "lucide-react";
import { useState } from "react";
import type { WebPullRequest } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { LINK_PROPS, safeHref } from "./links.js";

/**
 * The pull requests (GitHub) and merge requests (GitLab) a sub-session
 * opened: a few characters at the end of its row's small line in the rail, and
 * chips in one row under its opened view's header (PullRequestRow), each a link
 * to the request. Its state is a shape and a colour, and in words for a screen
 * reader and on hover (in the opened view with its title and the lines it
 * changes); while the host has not answered there is only the number. A
 * title is other people's text, shown as text.
 */

// i18n-dynamic: tasks:subsession.pullRequest.state.*
// i18n-dynamic: tasks:subsession.pullRequest.ci.*
// i18n-dynamic: tasks:subsession.pullRequest.kind.*

const LOOKS = {
  open: { Icon: GitPullRequest, tone: "text-pr-open", label: "tasks:subsession.pullRequest.state.open" },
  draft: { Icon: GitPullRequestDraft, tone: "text-muted-foreground", label: "tasks:subsession.pullRequest.state.draft" },
  merged: { Icon: GitMerge, tone: "text-pr-merged", label: "tasks:subsession.pullRequest.state.merged" },
  closed: { Icon: GitPullRequestClosed, tone: "text-destructive", label: "tasks:subsession.pullRequest.state.closed" },
} as const satisfies Record<NonNullable<WebPullRequest["state"]>, unknown>;
const CI = {
  passed: { tone: "text-pr-open", label: "tasks:subsession.pullRequest.ci.passed" },
  running: { tone: "text-warn", label: "tasks:subsession.pullRequest.ci.running" },
  failed: { tone: "text-destructive", label: "tasks:subsession.pullRequest.ci.failed" },
} as const satisfies Record<NonNullable<WebPullRequest["ci"]>, unknown>;
const KINDS = { github: "tasks:subsession.pullRequest.kind.github", gitlab: "tasks:subsession.pullRequest.kind.gitlab" } as const;

/** How one is drawn; a state or check this page does not know (a newer daemon) is drawn as not known. */
function lookOf(pr: WebPullRequest) {
  const state = pr.state !== undefined && Object.hasOwn(LOOKS, pr.state) ? LOOKS[pr.state] : undefined;
  // Its checks matter while it is open: a draft's are still its author's business.
  const ci = pr.state === "open" && pr.ci !== undefined && Object.hasOwn(CI, pr.ci) ? CI[pr.ci] : undefined;
  return { Icon: state?.Icon ?? GitPullRequest, tone: state?.tone ?? "text-muted-foreground", state, ci };
}

/** #12 on GitHub, !12 on GitLab. */
function pullRequestNumber(pr: Pick<WebPullRequest, "provider" | "number">): string {
  return `${pr.provider === "gitlab" ? "!" : "#"}${pr.number}`;
}

/** "Pull request #12, open, CI passed": what the shapes and colours say, and no more than is known. */
export function pullRequestLabel(pr: WebPullRequest): string {
  const { state, ci } = lookOf(pr);
  const request = i18n.t(pr.provider === "gitlab" ? KINDS.gitlab : KINDS.github, { number: pullRequestNumber(pr) });
  if (!state) return request;
  return ci ? i18n.t("tasks:subsession.pullRequest.labelWithCi", { request, state: i18n.t(state.label), ci: i18n.t(ci.label) })
    : i18n.t("tasks:subsession.pullRequest.label", { request, state: i18n.t(state.label) });
}

function CiMark({ ci }: { ci: WebPullRequest["ci"] }) {
  const cls = "size-[9px] shrink-0";
  if (ci === "passed") return <Check aria-hidden="true" data-ci={ci} className={cn(cls, CI.passed.tone)} strokeWidth={3.4} />;
  if (ci === "failed") return <X aria-hidden="true" data-ci={ci} className={cn(cls, CI.failed.tone)} strokeWidth={3.4} />;
  // Still under reduced motion (styles.css): the open ring differs from the other two by shape.
  return <svg aria-hidden="true" data-ci="running" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="4" className={cn(cls, CI.running.tone, "animate-spin [animation-duration:1.6s]")}>
    <circle cx="12" cy="12" r="9" strokeOpacity="0.28" /><path d="M12 3a9 9 0 0 1 9 9" strokeLinecap="round" /></svg>;
}

const CHIP = "inline-flex h-5 items-center gap-1 rounded-[6px] bg-foreground/[0.06] pr-[7px] pl-[5px] text-[11px] leading-none whitespace-nowrap text-foreground/82 tabular-nums";

/** What several requests' checks come to: one failed, else one still running, else passed when every open one has. */
function checksOf(list: readonly WebPullRequest[]): WebPullRequest["ci"] {
  const open = list.filter((pr) => pr.state === "open" && pr.ci !== undefined && Object.hasOwn(CI, pr.ci));
  if (open.some((pr) => pr.ci === "failed")) return "failed";
  if (open.some((pr) => pr.ci === "running")) return "running";
  return open.length > 0 && open.length === list.filter((pr) => pr.state === "open").length ? "passed" : undefined;
}

/**
 * A row's requests, in its small line: the one's number, its state's shape and its checks; of
 * several, how many there are and what their checks come to. Text, not a link (it stands in the
 * row's button, and a link in a button is no link to a screen reader): the links are in the opened task.
 */
export function PullRequestSummary({ list }: { list: readonly WebPullRequest[] }) {
  const { t } = useTranslation("tasks");
  const rows = list.filter((pr) => safeHref(pr.url));
  if (!rows.length) return null;
  const one = rows.length === 1 ? rows[0] : undefined;
  const { Icon, tone } = one ? lookOf(one) : rows.every((pr) => pr.state === "merged") ? LOOKS.merged : { Icon: GitPullRequest, tone: "text-muted-foreground" };
  const ci = one ? lookOf(one).ci && one.ci : checksOf(rows);
  const said = one ? pullRequestLabel(one) : ci ? t("subsession.pullRequest.countWithCi", { count: rows.length, ci: i18n.t(CI[ci].label) }) : t("subsession.pullRequest.count", { count: rows.length });
  return <span data-testid="pull-request-summary" data-count={rows.length} className="inline-flex h-[16.5px] shrink-0 items-center gap-[3px] self-start leading-none whitespace-nowrap tabular-nums">
    <Icon aria-hidden="true" className={cn("size-[11px] shrink-0", tone)} strokeWidth={2.2} />
    <span aria-hidden="true">{one ? pullRequestNumber(one) : formatNumber(rows.length)}</span>{ci ? <CiMark ci={ci} /> : null}
    <span className="sr-only">{said}</span></span>;
}

/** A row's card has each request on a line of its own, a link, with what it is called. */
export function PullRequestLines({ list }: { list: readonly WebPullRequest[] }) {
  const rows = list.filter((pr) => safeHref(pr.url));
  if (!rows.length) return null;
  return <ul data-testid="card-pull-requests" className="m-0 list-none space-y-px p-0">
    {rows.map((pr) => { const { Icon, tone, ci } = lookOf(pr);
      return <li key={pr.url}><a href={pr.url} {...LINK_PROPS} aria-label={pullRequestDetail(pr)} data-pull-request={pr.number}
        className="-mx-1.5 flex items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[12px] leading-snug text-foreground/85 transition-colors hover:bg-foreground/[0.06] hover:text-foreground">
        <Icon aria-hidden="true" className={cn("size-3 shrink-0", tone)} strokeWidth={2.2} /><span className="shrink-0 tabular-nums">{pullRequestNumber(pr)}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{pr.title ?? projectOf(pr.url)}</span>{ci ? <CiMark ci={pr.ci} /> : null}</a></li>; })}
  </ul>;
}

/** A request as an opened task names it on hover and to a screen reader: its number and state, what it is called, how many lines it changes. */
function pullRequestDetail(pr: WebPullRequest): string {
  const label = pullRequestLabel(pr);
  const named = pr.title ? i18n.t("tasks:subsession.pullRequest.titled", { label, title: pr.title }) : label;
  return pr.additions !== undefined && pr.deletions !== undefined
    ? i18n.t("tasks:subsession.pullRequest.changed", { request: named, additions: formatNumber(pr.additions), deletions: formatNumber(pr.deletions) }) : named;
}

/**
 * An opened task's pull requests: chips under its header. A chip is the request's number, its state's
 * shape and its checks; what it is called and the lines it changes are its hover text and what a screen
 * reader hears. On a touch screen, with no hover, the chip also carries what it is called (its project
 * when the title is not known), cut to one line. The header does not scroll with the page under it, so
 * more than CHIPS_MOST are one line: two of them (still going on first, then the newest) without their
 * titles, which fit the narrowest rail, and a button for the rest. Opened, all of them are there in the order they were opened, in a
 * box that scrolls once it is a third of the window.
 */
const CHIPS_MOST = 3;
const CHIPS_FOLDED = 2;
/** The few that stand for all: those not merged or closed, then the newest (the list is oldest first). */
function leading(rows: readonly WebPullRequest[]): WebPullRequest[] {
  const settled = (pr: WebPullRequest) => pr.state === "merged" || pr.state === "closed";
  const newest = [...rows].reverse();
  return [...newest.filter((pr) => !settled(pr)), ...newest.filter(settled)].slice(0, CHIPS_FOLDED);
}
export function PullRequestRow({ list, className }: { list: readonly WebPullRequest[] | undefined; className?: string }) {
  const { t } = useTranslation("tasks");
  const [open, setOpen] = useState(false);
  const rows = (list ?? []).filter((pr) => safeHref(pr.url));
  if (!rows.length) return null;
  const many = rows.length > CHIPS_MOST, folded = many && !open;
  return <ul aria-label={t("subsession.pullRequest.heading")} data-testid="subsession-pull-requests" className={cn("m-0 mt-2 flex list-none gap-1 p-0", folded ? "flex-nowrap" : "flex-wrap", many && open && "max-h-[33vh] overflow-y-auto", className)}>
    {(folded ? leading(rows) : rows).map((pr) => { const { Icon, tone, state, ci } = lookOf(pr); const detail = pullRequestDetail(pr);
      return <li key={pr.url} className="flex shrink-0">
        <a href={pr.url} {...LINK_PROPS} aria-label={detail} title={detail} data-pull-request={pr.number} data-state={state ? pr.state : undefined}
          className={cn(CHIP, "transition-colors hover:bg-foreground/[0.12] hover:text-foreground")}>
          <Icon aria-hidden="true" className={cn("size-[11.5px] shrink-0", tone)} strokeWidth={2.2} /><span>{pullRequestNumber(pr)}</span>{ci ? <CiMark ci={pr.ci} /> : null}
          {/* Where there is no hover to say what it is called (a touch screen), the chip says it; not in a short window, where the chips share the state's line. */}
          <span data-pull-request-title className={cn("hidden max-w-[15em] truncate text-foreground/80", !folded && "pointer-coarse:inline-block short:pointer-coarse:hidden")}>{pr.title ?? projectOf(pr.url)}</span></a></li>; })}
    {many ? <li className="flex shrink-0"><button type="button" aria-expanded={open} aria-label={open ? t("subsession.updates.fewer") : t("subsession.updates.more", { count: rows.length })} onClick={() => setOpen((v) => !v)}
      className={cn(CHIP, "cursor-pointer px-[7px] text-muted-foreground transition-colors hover:bg-foreground/[0.12] hover:text-foreground")}>
      {open ? <ChevronUp aria-hidden="true" className="size-3" strokeWidth={2.2} /> : `+${formatNumber(rows.length - CHIPS_FOLDED)}`}</button></li> : null}
  </ul>;
}

/** "acme/app": what names a request whose title is not known. */
function projectOf(url: string): string {
  return new URL(url).pathname.slice(1).replace(/\/(?:pull|-\/merge_requests)\/\d+$/, "");
}

