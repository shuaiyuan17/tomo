import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronUp, RefreshCw } from "lucide-react";
import type { WebRateLimit, WebUsage } from "../../src/web/protocol.js";
import { rateLimitNotice } from "./composer-status.js";
import { api } from "./api.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { MeterRow } from "./meter-row.js";
import { formatNumber } from "./i18n/format.js";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { elapsedPercent, isWarn, leftLabel, windowForLimit, localizeUsage, paceLabel, planName, nextUsageDelay, RequestGate, splitWindows, runsOutIn, updatedLabel, usageNotice, windowTitle, type UsageSchedule } from "./usage.js";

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
  // A row for the same limit turns to the warning colour and says its percentage: the sentence is then for a screen
  // reader only, until the limit is reached.
  const limited = usage?.profiles || !live || live.status === "allowed" ? undefined : windowForLimit(live.limit, main);
  const liveNotice = usage?.profiles ? undefined : rateLimitNotice(live, now, !!limited);
  const notice = failed ? t("usage.unreachable") : usage && usageNotice(usage);
  const refresh = <Button variant="ghost" size="icon" aria-label={t("usage.refreshLabel")} title={usage ? t("usage.refreshTitle", { updated: updatedLabel(usage.updatedAt, now) }) : t("usage.refresh")} disabled={loading || !ready} onClick={() => void load(true)}
    className="-my-1.5 size-7 shrink-0 rounded-lg text-muted-foreground max-phone:-my-2 max-phone:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5">
    <RefreshCw className={cn(spinning && "animate-spin")} onAnimationIteration={() => { if (!loading) setSpinning(false); }} strokeWidth={1.75} /></Button>;
  const status = <p className="m-0 min-w-0 text-[12px] leading-relaxed text-muted-foreground" role="status">{notice && (usage?.stale ? t("usage.stale", { notice }) : notice)}</p>;
  /** The last row opens the rest above it: when it runs out, per model, the plan, when it was read, read again. */
  const last = main.at(-1);
  const row = (window: Window, name: ReactNode, compact = false) => <UsageRow key={window.id} title={rowTitle(window)} name={name} window={window} now={now} warned={window === limited} compact={compact} />;
  if (usage?.state === "api_key") return null;
  const week = main.find((w) => w.group === "weekly");
  const runsOut = week && usage && !usage.stale && !failed ? runsOutIn(week, usage.updatedAt ?? now, now) : undefined;
  return <section className="shrink-0 px-0.5 pt-2" aria-labelledby="usage-heading">
    <h2 className="sr-only" id="usage-heading">{t("usage.heading")}</h2>
    {liveNotice && <p className={cn("m-0 mb-3 text-[12px] leading-relaxed font-medium text-warn", limited && live?.status !== "rejected" && "sr-only")} role="status">{liveNotice}</p>}
    {!usage && !failed && <p className="m-0 min-h-[31px] text-[13px] text-muted-foreground" role="status">{locked ? t("usage.locked") : t("state.loading")}</p>}
    {usage?.profiles && <div className="max-h-[35dvh] overflow-y-auto short:max-h-none">{usage.profiles.map((p) => <div key={p.name} className="mb-4 space-y-3">
      <p className="m-0 break-words text-[13px] font-medium">{p.selected ? t("usage.profiles.selected", { name: p.name })
        : p.state === "exhausted" ? t("usage.profiles.exhausted", { name: p.name })
        : p.state === "available" ? t("usage.profiles.available", { name: p.name }) : t("usage.profiles.unknown", { name: p.name })}</p>
      {p.windows.map((w) => row(w, rowTitle(w)))}
    </div>)}</div>}
    {last && <Popover>
      <PopoverAnchor asChild><div className="space-y-3.5">
        {main.map((window) => window !== last ? row(window, rowTitle(window)) : <div key={window.id} className="relative">{row(window, <PopoverTrigger
          className="group/more inline-flex items-center gap-1 rounded-md transition-colors after:absolute after:-inset-x-0.5 after:-inset-y-1 hover:text-foreground max-phone:after:-inset-y-2 pointer-coarse:after:-inset-y-2">
          {rowTitle(window)}<ChevronUp aria-hidden="true" className="size-3 text-muted-foreground fade-0 transition-[--fade] max-[800px]:hidden max-phone:block group-hover/more:fade-100 group-focus-visible/more:fade-100 group-aria-expanded/more:fade-100 pointer-coarse:fade-100 [@media(hover:none)]:fade-100" /></PopoverTrigger>)}</div>)}
      </div></PopoverAnchor>
      <PopoverContent side="top" align="start" sideOffset={14} alignOffset={-12} collisionPadding={8} aria-label={t("usage.heading")}
        className="flex max-h-(--radix-popover-content-available-height) w-[calc(var(--radix-popover-trigger-width)+24px)] max-w-[calc(100vw-1rem)] flex-col gap-3.5 overflow-y-auto rounded-xl p-3 text-[13px]">
        {runsOut !== undefined && <p className="m-0 text-[12px] leading-snug break-keep text-warn">{t("usage.runsOut", { span: paceLabel(runsOut) })}</p>}
        {scoped.map((window) => row(window, rowTitle(window), true))}
        <div className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
          <span className="min-w-0 truncate">{[usage?.plan && planName(usage.plan), usage && updatedLabel(usage.updatedAt, now)].filter(Boolean).join(t("format.separator"))}</span>{refresh}</div>
      </PopoverContent>
    </Popover>}
    {/* Only per-model limits: nothing to open them from, so they stand by themselves. */}
    {!last && scoped.length > 0 && <div className="mb-3 space-y-3.5">{scoped.map((window) => row(window, rowTitle(window)))}</div>}
    {last ? notice && <div className="mt-3">{status}</div> : (usage || failed) && <div className="flex items-start justify-between gap-2">{status}{refresh}</div>}
  </section>;
});

type Window = WebUsage["windows"][number];

/** The plan's week is "This week" here; everything else as the rest of the page names it. */
function rowTitle(window: Window): string {
  return !window.scoped && window.group === "weekly" ? i18n.t("common:usage.thisWeek") : windowTitle(window);
}

function UsageRow({ title, name, window, now, warned, compact }: { title: string; name: ReactNode; window: Window; now: number; warned?: boolean; compact?: boolean }) {
  const { t } = useTranslation();
  const mark = elapsedPercent(window, now);
  const percent = (value: number) => formatNumber(Math.round(value) / 100, { style: "percent" });
  return <MeterRow name={name} compact={compact} label={t("usage.rowLabel", { title })} mark={mark} title={mark === undefined ? undefined : t("usage.elapsed", { percent: percent(mark) })}
    detail={leftLabel(window, now)} value={window.percent === null ? "—" : percent(window.percent)} percent={window.percent ?? undefined}
    tone={warned || isWarn(window) ? "warn" : undefined} />;
}
