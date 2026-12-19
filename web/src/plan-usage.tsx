import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, RefreshCw } from "lucide-react";
import type { WebRateLimit, WebUsage } from "../../src/web/protocol.js";
import { rateLimitNotice } from "./composer-status.js";
import { api } from "./api.js";
import { useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { isWarn, windowForLimit, localizeUsage, planName, nextUsageDelay, RequestGate, resetLabel, splitWindows, updatedLabel, usageNotice, windowTitle, type UsageSchedule } from "./usage.js";

/**
 * Claude subscription usage (the same numbers as `/usage`). Loads on open,
 * then when the server's cache expires while the tab is visible, at once when
 * the tab or window comes back after that, and on demand; the daemon caches
 * (10 minutes), debounces and backs off a 429. A restarted daemon (a new
 * epoch, as after an account switch) drops what was shown and reads again.
 */
export const PlanUsage = memo(function PlanUsage({ ready, locked, live, epoch }: { ready: boolean;
  /** The daemon's run (bootstrap `epoch`): when it changes, the numbers shown are another run's. */
  epoch?: string;
  /** The page has no access link yet: nothing will load until it is opened with one. */
  locked?: boolean;
  /** The rate-limit state the SDK last pushed (`rate_limit_event`): shown at once, and the bars are re-read when it changes. */
  live?: WebRateLimit }) {
  const { t } = useTranslation();
  const [usage, setUsage] = useState<WebUsage>();
  const [loading, setLoading] = useState(false);
  // The refresh icon spins while loading and finishes its turn instead of
  // snapping back when a read comes back quickly.
  const [spinning, setSpinning] = useState(false);
  useEffect(() => {
    if (loading) setSpinning(true);
    else if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) setSpinning(false);
  }, [loading]);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The latest answer, for scheduling outside React's render cycle.
  const latest = useRef<UsageSchedule>({ failed: false, lastAttemptAt: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const schedule = useCallback((load: (refresh: boolean) => Promise<void>) => {
    clearTimeout(timer.current);
    if (document.hidden) return;
    const delay = nextUsageDelay(latest.current, Date.now());
    timer.current = setTimeout(() => void load(false), delay);
  }, []);
  // One request at a time; each carries a sequence number and a response
  // that is not from the latest request is dropped.
  const gate = useRef(new RequestGate());
  const mounted = useRef(true);
  const abort = useRef<AbortController | undefined>(undefined);
  const load = useCallback(async (refresh: boolean): Promise<void> => {
    const mine = gate.current.begin();
    if (mine === null) return;
    clearTimeout(timer.current);
    abort.current?.abort();
    const controller = abort.current = new AbortController();
    // Recorded when the request starts, so a slow answer cannot push the next one back.
    latest.current = { ...latest.current, lastAttemptAt: Date.now() };
    setLoading(true);
    try {
      const raw = await api<WebUsage>(`/usage${refresh ? "?refresh=1" : ""}`, { signal: controller.signal });
      if (!mounted.current || controller.signal.aborted || !gate.current.current(mine)) return;
      const value = localizeUsage(raw, Date.now());
      latest.current = { ...latest.current, usage: value, failed: false }; setUsage(value); setFailed(false);
    } catch {
      if (!mounted.current || controller.signal.aborted || !gate.current.current(mine)) return;
      latest.current = { ...latest.current, failed: true }; setFailed(true);
    } finally {
      gate.current.end();
      if (mounted.current && !controller.signal.aborted && gate.current.current(mine)) { setLoading(false); setNow(Date.now()); schedule(load); }
    }
  }, [schedule]);
  // Only once the page is authenticated (bootstrap sets the cookie). Next
  // reads follow the server's cache expiry; hidden tabs pause, and a tab
  // that comes back past the expiry reads at once (else waits for it).
  useEffect(() => {
    mounted.current = true;
    if (!ready) return () => { mounted.current = false; abort.current?.abort(); clearTimeout(timer.current); };
    void load(false);
    // Back in view (the tab, or the window it is in): read at once when a read came due while away, else wait for it.
    const onBack = () => {
      if (document.hidden) { clearTimeout(timer.current); return; }
      setNow(Date.now());
      if (nextUsageDelay(latest.current, Date.now()) === 0) void load(false);
      else schedule(load);
    };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    const tick = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 30_000);
    return () => {
      mounted.current = false;
      abort.current?.abort();
      clearTimeout(timer.current);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [load, schedule, ready]);

  // Another run of the daemon (a restart, an account switch): what is shown is not its reading.
  const seenEpoch = useRef(epoch);
  useEffect(() => {
    if (!ready || epoch === undefined || seenEpoch.current === epoch) return;
    const first = seenEpoch.current === undefined;
    seenEpoch.current = epoch;
    if (first) return;
    latest.current = { failed: false, lastAttemptAt: 0 };
    setUsage(undefined); setFailed(false);
    void load(false);
  }, [epoch, ready, load]);

  // A pushed change of state (a warning, a rejection, a reset) is newer than the cached bars.
  const liveKey = live ? `${live.status}:${live.limit ?? ""}` : "";
  const seenLive = useRef(liveKey);
  useEffect(() => {
    if (!ready || seenLive.current === liveKey) return;
    seenLive.current = liveKey;
    void load(true);
  }, [liveKey, ready, load]);
  const { main, scoped } = useMemo(() => splitWindows(usage?.windows ?? []), [usage?.windows]);
  // A bar for the same limit says its percentage and reset: the line leaves them to it (one number per limit).
  const liveNotice = usage?.profiles ? undefined : rateLimitNotice(live, now, !!windowForLimit(live?.limit, main));
  const notice = failed ? t("usage.unreachable") : usage && usageNotice(usage);
  return <section className="mt-7 px-0.5" aria-labelledby="usage-heading">
    <div className="mb-2 flex items-center justify-between gap-2">
      <p className="eyebrow m-0" id="usage-heading">{t("usage.heading")}{usage?.plan ? <span className="normal-case tracking-normal">{t("format.separator")}{planName(usage.plan)}</span> : null}</p>
      <Button variant="ghost" size="icon" aria-label={t("usage.refreshLabel")} title={usage ? t("usage.refreshTitle", { updated: updatedLabel(usage.updatedAt, now) }) : t("usage.refresh")} disabled={loading || !ready} onClick={() => void load(true)}
        className="-my-1 size-7 rounded-lg text-muted-foreground max-phone:-my-2 max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5">
        <RefreshCw className={cn(spinning && "animate-spin")} onAnimationIteration={() => { if (!loading) setSpinning(false); }} strokeWidth={1.75} /></Button>
    </div>
    {liveNotice && <p className="m-0 mb-3 text-[12px] leading-relaxed font-medium text-warn" role="status">{liveNotice}</p>}
    {!usage && !failed && <p className="m-0 text-[13px] text-muted-foreground" role="status">{locked ? t("usage.locked") : t("state.loading")}</p>}
    {usage?.profiles?.map((p) => <div key={p.name} className="mb-3 space-y-2">
      <p className="m-0 break-words text-[13px] font-medium">{p.selected ? t("usage.profiles.selected", { name: p.name })
        : p.state === "exhausted" ? t("usage.profiles.exhausted", { name: p.name })
        : p.state === "available" ? t("usage.profiles.available", { name: p.name }) : t("usage.profiles.unknown", { name: p.name })}</p>
      {p.windows.map((w) => <UsageRow key={w.id} title={windowTitle(w)} window={w} now={now} />)}
    </div>)}
    {main.length > 0 && <div className="space-y-3">{main.map((window) => <UsageRow key={window.id} title={windowTitle(window)} window={window} now={now} />)}</div>}
    {scoped.length > 0 && <Collapsible className="group/models mt-3">
      <CollapsibleTrigger className="flex items-center gap-1 rounded-md px-0.5 py-0.5 text-[12px] max-phone:-my-2 max-phone:py-2.5 text-muted-foreground transition-colors hover:text-foreground">
        <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/models:rotate-90" />{t("usage.byModel", { count: scoped.length })}</CollapsibleTrigger>
      <CollapsibleContent><div className="space-y-3 pt-2.5">{scoped.map((window) => <UsageRow key={window.id} title={windowTitle(window)} window={window} now={now} compact />)}</div></CollapsibleContent>
    </Collapsible>}
    {notice && <p className={cn("m-0 text-[12px] leading-relaxed text-muted-foreground", main.length && "mt-3")} role="status">{usage?.stale ? t("usage.stale", { notice }) : notice}</p>}
  </section>;
});

function UsageRow({ title, window, now, compact }: { title: string; window: WebUsage["windows"][number]; now: number; compact?: boolean }) {
  const { t } = useTranslation();
  const warn = isWarn(window);
  const reset = resetLabel(window, now, true);
  return <div>
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <span className={cn("min-w-0 truncate text-[13px]", compact && "text-[12px]")}>{title}{reset && <span className="ml-2 text-[11px] text-muted-foreground">{reset}</span>}</span>
      <span className={cn("text-[13px] tabular-nums", warn ? "font-medium text-warn" : "text-muted-foreground")}>{window.percent === null ? "—" : formatNumber(Math.round(window.percent) / 100, { style: "percent" })}</span>
    </div>
    {window.percent !== null && <Progress max={100} value={Math.min(100, Math.max(0, window.percent))} aria-label={t("usage.rowLabel", { title })}
      className={cn("h-1.5 bg-foreground/[0.08]", warn && "[&>[data-slot=progress-indicator]]:bg-warn")} />}
  </div>;
}
