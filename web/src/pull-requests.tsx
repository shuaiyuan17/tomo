import { Check, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, X } from "lucide-react";
import type { WebPullRequest } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { LINK_PROPS, safeHref } from "./links.js";

/**
 * The pull requests (GitHub) and merge requests (GitLab) a sub-session
 * opened: small chips under its title in the rail, and a card in its opened
 * view. Each is a link to the request. Its state is a shape and a colour, and
 * in words for a screen reader and on hover; while the host has not answered
 * there is only the number. A title is other people's text, shown as text.
 */

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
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
export function pullRequestNumber(pr: Pick<WebPullRequest, "provider" | "number">): string {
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

/** At most this many chips on a row; the rest are a count. */
export const CHIPS_SHOWN = 3;
/** The ones a row shows, in the order they were opened: those still open before merged and closed ones, then the newest. */
export function shownPullRequests(list: readonly WebPullRequest[]): { shown: WebPullRequest[]; more: number } {
  const over = (pr: WebPullRequest) => pr.state === "merged" || pr.state === "closed";
  const first = [...list].reverse().sort((a, b) => Number(over(a)) - Number(over(b))).slice(0, CHIPS_SHOWN);
  return { shown: list.filter((pr) => first.includes(pr)), more: list.length - first.length };
}

function CiMark({ ci }: { ci: WebPullRequest["ci"] }) {
  const cls = "size-[9px] shrink-0";
  if (ci === "passed") return <Check aria-hidden="true" data-ci={ci} className={cn(cls, CI.passed.tone)} strokeWidth={3.4} />;
  if (ci === "failed") return <X aria-hidden="true" data-ci={ci} className={cn(cls, CI.failed.tone)} strokeWidth={3.4} />;
  // Still under reduced motion (styles.css): the open ring differs from the other two by shape.
  return <svg aria-hidden="true" data-ci="running" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="4" className={cn(cls, CI.running.tone, "animate-spin [animation-duration:1.6s]")}>
    <circle cx="12" cy="12" r="9" strokeOpacity="0.28" /><path d="M12 3a9 9 0 0 1 9 9" strokeLinecap="round" /></svg>;
}

const CHIP = "inline-flex h-5 items-center gap-1 rounded-[7px] border bg-card pr-[7px] pl-[5px] text-[11px] leading-none whitespace-nowrap text-foreground/82 tabular-nums";

/**
 * A row's chips. They stand beside the row's button, not in it (a link in a
 * button is no link to a screen reader); around them a click still opens the
 * row, on one it opens the pull request only.
 */
export function PullRequestChips({ list, onOpenRow }: { list: readonly WebPullRequest[]; onOpenRow: () => void }) {
  const { t } = useTranslation("tasks");
  const { shown, more } = shownPullRequests(list.filter((pr) => safeHref(pr.url)));
  if (!shown.length) return null;
  return <div data-testid="pull-request-chips" onClick={onOpenRow} className="flex cursor-pointer flex-wrap gap-1 pt-[5px] pr-2.5 pb-2 pl-8">
    {shown.map((pr) => { const { Icon, tone, state, ci } = lookOf(pr); const label = pullRequestLabel(pr);
      return <a key={pr.url} href={pr.url} {...LINK_PROPS} onClick={(event) => event.stopPropagation()} aria-label={label} title={label} data-pull-request={pr.number} data-state={state ? pr.state : undefined}
        className={cn(CHIP, "transition-colors hover:border-foreground/25 hover:text-foreground")}>
        <Icon aria-hidden="true" className={cn("size-[11.5px] shrink-0", tone)} strokeWidth={2.2} /><span>{pullRequestNumber(pr)}</span>{ci ? <CiMark ci={pr.ci} /> : null}</a>; })}
    {more > 0 ? <span data-testid="pull-requests-more" title={t("subsession.pullRequest.more", { count: more })} className={cn(CHIP, "pl-[7px] text-muted-foreground")}>
      <span aria-hidden="true">+{formatNumber(more)}</span><span className="sr-only">{t("subsession.pullRequest.more", { count: more })}</span></span> : null}
  </div>;
}

/** An opened task's pull requests, a row each: what it is called, its number and state in words, and how many lines it changes. */
export function PullRequestCard({ list }: { list: readonly WebPullRequest[] | undefined }) {
  const { t } = useTranslation("tasks");
  const rows = (list ?? []).filter((pr) => safeHref(pr.url));
  if (!rows.length) return null;
  return <ul aria-label={t("subsession.pullRequest.heading")} data-testid="subsession-pull-requests" className="m-0 mt-2.5 max-h-[32vh] list-none overflow-y-auto rounded-xl border bg-card p-0">
    {rows.map((pr) => { const { Icon, tone, state, ci } = lookOf(pr); const label = pullRequestLabel(pr);
      return <li key={pr.url} className="border-t first:border-t-0">
        <a href={pr.url} {...LINK_PROPS} data-press="row" aria-label={pr.title ? t("subsession.pullRequest.titled", { label, title: pr.title }) : label} title={pr.title ? t("subsession.pullRequest.titled", { label, title: pr.title }) : label}
          className="flex gap-2 px-2.5 py-2 text-foreground no-underline transition-colors hover:bg-foreground/[0.04] focus-visible:-outline-offset-2">
          <Icon aria-hidden="true" className={cn("mt-0.5 size-3.5 shrink-0", tone)} strokeWidth={2} />
          <span className="block min-w-0 flex-1">
            <span data-pull-request-title className="block truncate text-[12.5px] leading-[1.4] font-medium">{pr.title ?? projectOf(pr.url)}</span>
            <span className="flex items-center gap-[5px] text-[11px] leading-normal text-muted-foreground tabular-nums">
              <span>{pullRequestNumber(pr)}</span>
              {state ? <><span aria-hidden="true" className="before:content-['·']" /><span data-pull-request-state className={cn("inline-flex min-w-0 items-center gap-[3px]", (ci ?? state).tone)}>{ci ? <CiMark ci={pr.ci} /> : null}
                <span className="first-letter:uppercase">{i18n.t((ci ?? state).label)}</span></span></> : null}
              {pr.additions !== undefined && pr.deletions !== undefined ? <span data-pull-request-lines className="ml-auto shrink-0">
                <span className="text-pr-open">+{formatNumber(pr.additions)}</span>{" "}<span className="text-destructive">−{formatNumber(pr.deletions)}</span></span> : null}
            </span>
          </span></a></li>; })}
  </ul>;
}

/** "acme/app": what names a request whose title is not known. */
function projectOf(url: string): string {
  return new URL(url).pathname.slice(1).replace(/\/(?:pull|-\/merge_requests)\/\d+$/, "");
}
