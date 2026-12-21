import { useEffect, useState } from "react";
import { MousePointerClick, X } from "lucide-react";
import type { WebTakeover } from "../../src/web/takeover-protocol.js";
import { ApiError, type WebBootstrap } from "./api.js";
import { useAgentName } from "./agent-name.js";
import { timeLeft } from "./credential-card.js";
import { acceptTakeover, finishTakeover, takeoverTicket } from "./takeover-stream.js";
import { noteTakeover, openTakeover } from "./takeover-open.js";
import { Button } from "@/components/ui/button";
import { i18n, useTranslation } from "./i18n/index.js";

/** What the card says when the server refuses (fixed codes only). */
function takeoverError(code: string, agent: string): string {
  if (code === "takeover_closed" || code === "takeover_not_running") return i18n.t("chat:takeover.error.closed");
  if (code === "takeover_busy" || code === "takeover_active") return i18n.t("chat:takeover.error.busy");
  if (code === "browser_unavailable" || code === "takeover_unavailable") return i18n.t("chat:takeover.error.unavailable");
  if (code === "epoch_changed") return i18n.t("chat:takeover.error.restarted");
  if (code === "takeover_changed") return i18n.t("chat:takeover.error.changed");
  if (code === "takeover_browser_busy") return i18n.t("chat:takeover.error.running", { agent });
  return i18n.t("chat:takeover.error.other");
}

/**
 * An agent's `browser_takeover`: the site (host only) and its reason. Take
 * over opens the viewer; Can't do it answers without opening anything. The
 * card goes when the daemon closes the takeover (`takeovers`).
 */
export function TakeoverCard({ takeover, bootstrap, refresh }: { takeover: WebTakeover; bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap> }) {
  const agent = useAgentName();
  const { t } = useTranslation("chat");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setError(null); setBusy(false); noteTakeover(null); }, [takeover.id]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1_000); return () => clearInterval(timer); }, []);
  const titleId = `takeover-title-${takeover.id}`;
  const active = takeover.state === "active";
  const requester = takeover.requester.kind === "task"
    ? (takeover.requester.title ? t("takeover.byTaskTitle", { id: takeover.requester.taskId, title: takeover.requester.title }) : t("takeover.byTask", { id: takeover.requester.taskId }))
    : t("takeover.byOwner", { agent });

  const run = async (work: () => Promise<void>) => {
    if (!bootstrap || busy) return;
    setBusy(true); setError(null);
    try { await work(); }
    catch (err) {
      const code = err instanceof ApiError ? err.code : "";
      // The card goes with the takeover; the reason stays below the composer until dismissed.
      if (code === "takeover_changed") noteTakeover("changed");
      setError(code);
    }
    finally { setBusy(false); }
  };
  const take = (force = false) => run(async () => {
    const ticket = active ? await takeoverTicket(takeover.id, bootstrap!, refresh) : await acceptTakeover(takeover.id, bootstrap!, refresh, force);
    openTakeover({ id: takeover.id, ticket });
  });
  const decline = () => run(async () => { await finishTakeover(takeover.id, "failed", bootstrap!, refresh); });

  return <section role="dialog" aria-modal="false" aria-labelledby={titleId} data-testid="takeover-card"
    className="motion-enter mb-2 rounded-2xl border bg-card px-4 py-3 shadow-sm">
    <div className="flex items-center gap-2">
      <MousePointerClick className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <h2 id={titleId} className="m-0 min-w-0 truncate text-[13px] font-medium">{t("takeover.title", { agent })}</h2>
      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums" aria-label={active ? undefined : t("card.timeLeft")}>
        {active ? t("takeover.active") : timeLeft(takeover.expiresAt, now)}</span>
    </div>
    <p className="m-0 mt-2 font-mono text-[12.5px] leading-snug text-foreground [overflow-wrap:anywhere]" data-testid="takeover-site">{takeover.site}</p>
    <p className="m-0 mt-0.5 text-[11.5px] text-muted-foreground [overflow-wrap:anywhere]" data-testid="takeover-space">{t("takeover.space", { space: takeover.space })}</p>
    <p className="mt-1 mb-0 text-[12.5px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">
      <span className="text-foreground/80">{takeover.reason}</span> <span className="whitespace-nowrap">{t("takeover.unverified", { agent })}</span></p>
    <p className="m-0 mt-1 truncate text-[11.5px] text-muted-foreground" data-testid="takeover-requester">{requester}</p>
    <div className="mt-3 flex gap-2">
      <Button type="button" size="sm" className="h-8 rounded-lg" disabled={busy} onClick={() => void take()}>{active ? t("takeover.resume") : t("takeover.takeOver")}</Button>
      {error === "takeover_browser_busy" && <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg" disabled={busy}
        data-testid="takeover-force" onClick={() => void take(true)}>{t("takeover.force")}</Button>}
      <Button type="button" size="sm" variant="ghost" className="ml-auto h-8 rounded-lg text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => void decline()}>{t("takeover.decline")}</Button>
    </div>
    <p className="m-0 mt-2 text-[11.5px] leading-snug text-muted-foreground">{t("takeover.hint", { agent })}</p>
    {error !== null && <p role="status" className="m-0 mt-2 text-[12px] text-destructive">{takeoverError(error, agent)}</p>}
  </section>;
}

/** After a takeover could not start because its page changed: said once, until dismissed or the next card. */
export function TakeoverNotice() {
  const agent = useAgentName();
  const { t } = useTranslation("chat");
  return <div role="status" data-testid="takeover-notice" className="motion-enter mb-2 flex items-center gap-2 rounded-2xl border bg-card px-4 py-2 text-[12.5px] text-muted-foreground">
    <MousePointerClick className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
    <span className="min-w-0 flex-1">{t("takeover.changed", { agent })}</span>
    <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0 rounded-lg" aria-label={t("takeover.dismiss")} onClick={() => noteTakeover(null)}><X className="size-3.5" /></Button>
  </div>;
}
