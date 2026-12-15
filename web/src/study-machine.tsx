import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { WebMachine, WebMachineProcess, WebMachineVolume } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { formatDate, formatNumber } from "./i18n/format.js";
import { registerNamespace, useTranslation } from "./i18n/index.js";
import { machine as enMachine } from "./i18n/catalogs/en/machine.js";
import { machine as zhMachine } from "./i18n/catalogs/zh-Hans/machine.js";
import { BUSY_PERCENT, bytes, duration, FULL_PERCENT, percent, sortProcesses, traces, volumePercent, type TracePoint } from "./machine.js";
import { useResource } from "./study-data.js";
import { card, meta, Status } from "./study-ui.js";
import { useNow } from "./use-now.js";

registerNamespace("machine", enMachine, zhMachine);

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: machine:memory.pressure.*
// i18n-dynamic: machine:disks.role.*
// i18n-dynamic: machine:processes.kind.*

/** How often an open page asks again. */
const POLL_MS = 5_000;
/** Longer than the server takes at its slowest (two readings, each step with its own limit). */
const REQUEST_MS = 15_000;
/** With no new reading for this long, the page says its figures are old. */
const STALE_MS = 20_000;

const clock = (at: number) => formatDate(at, { hour: "numeric", minute: "2-digit" });
const WARN = "rounded-md border-warn/40 bg-warn/10 text-[11px] text-warn";
const ALARM = "rounded-md border-destructive/40 bg-destructive/10 text-[11px] text-destructive";
const QUIET = "rounded-md text-[11px] font-normal text-muted-foreground";
const figure = "m-0 font-serif text-[28px] leading-tight tracking-[-0.5px] tabular-nums";

/**
 * The Study's Machine page: how busy the machine Tomo runs on is, and with
 * what. Read-only. It polls while it is on screen and the tab is visible;
 * the server reads processes and disks only when asked (src/machine/monitor.ts).
 */
export function Machine({ reload }: { reload: number }) {
  const { t } = useTranslation("machine");
  const [resource, refetch] = useResource<WebMachine>("/machine", reload, { keepLast: true, timeoutMs: REQUEST_MS });
  useEffect(() => {
    const ask = () => { if (!document.hidden) refetch(); };
    const timer = setInterval(ask, POLL_MS);
    document.addEventListener("visibilitychange", ask);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", ask); };
  }, [refetch]);
  const value = resource.state === "ready" ? resource.value : undefined;
  return <Status resource={resource}>{value && <div className="viz space-y-4">
    <div className="grid grid-cols-2 gap-4 max-[800px]:grid-cols-1">
      <Cpu value={value} />
      <Memory value={value} />
    </div>
    <Disks volumes={value.volumes} />
    <Processes value={value} />
    <footer className={cn(meta, "flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1")}>
      <Freshness value={value} />
      <span>{value.uptimeSeconds === null ? t("uptimeUnknown") : t("uptime", { duration: duration(value.uptimeSeconds) })}</span>
      <span>{t("refreshNote")}</span>
    </footer>
  </div>}</Status>;
}

/** Says when readings stopped coming, by this browser's own clock (the machine's may differ). */
function Freshness({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const got = useRef({ value, at: Date.now() });
  if (got.current.value !== value) got.current = { value, at: Date.now() };
  // A hidden tab does not ask, so coming back starts the wait over.
  const [shownAt, setShownAt] = useState(0);
  useEffect(() => {
    const note = () => { if (!document.hidden) setShownAt(Date.now()); };
    document.addEventListener("visibilitychange", note);
    return () => document.removeEventListener("visibilitychange", note);
  }, []);
  const now = useNow(true);
  if (now - Math.max(got.current.at, shownAt) < STALE_MS) return null;
  return <Badge variant="outline" role="status" className={WARN}>{t("stale", { time: clock(got.current.at) })}</Badge>;
}

function Panel({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return <section aria-label={title} className={cn(card, "min-w-0 px-6 py-5 max-phone:px-4 max-phone:py-4", className)}>
    <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1.5"><h2 className="eyebrow m-0">{title}</h2>{aside}</div>
    {children}
  </section>;
}

function Cpu({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const { cpu, load } = value;
  const one = (n: number) => formatNumber(n, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  return <Panel title={t("cpu.title")} aside={cpu.percent !== null && cpu.percent >= BUSY_PERCENT && <Badge variant="outline" className={WARN}>{t("cpu.busy")}</Badge>}>
    <p className={cn(figure, "mt-1")} data-testid="machine-cpu">{cpu.percent === null ? <Missing /> : percent(Math.round(cpu.percent))}</p>
    <p className={cn(meta, "mt-1.5 mb-0 flex flex-wrap gap-x-2 tabular-nums")}>
      {cpu.cores !== null && <span>{t("cpu.cores", { count: cpu.cores })}</span>}
      <span title={load ? t("cpu.loadHint") : undefined}>{load ? t("cpu.load", { one: one(load[0]), five: one(load[1]), fifteen: one(load[2]) }) : t("cpu.noLoad")}</span>
    </p>
    <Hour view={value} field="cpuPercent" color="var(--series-1)" label={t("history.cpuLabel")} />
  </Panel>;
}

function Memory({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const { memory, swap } = value;
  const level = memory.pressure ?? "unknown";
  return <Panel title={t("memory.title")} aside={<Badge variant="outline" className={level === "critical" ? ALARM : level === "warning" ? WARN : QUIET}>{t(`memory.pressure.${level}`)}</Badge>}>
    <p className={cn(figure, "mt-1")} data-testid="machine-memory">{memory.usedBytes === null || memory.totalBytes === null ? <Missing />
      : <>{bytes(memory.usedBytes, 1024)} <span className="text-sm text-muted-foreground">/ {bytes(memory.totalBytes, 1024)}</span></>}</p>
    <p className={cn(meta, "mt-1.5 mb-0 tabular-nums")}>{!swap ? t("memory.swapUnknown") : swap.totalBytes === 0 ? t("memory.noSwap")
      : t("memory.swap", { used: bytes(swap.usedBytes, 1024), total: bytes(swap.totalBytes, 1024) })}</p>
    <Hour view={value} field="memoryPercent" color="var(--series-3)" label={t("history.memoryLabel")} />
  </Panel>;
}

function Missing() {
  const { t } = useTranslation("machine");
  return <span className="font-sans text-base tracking-normal text-muted-foreground">{t("unavailable")}</span>;
}

/** The last hour of one figure, on a fixed 0–100% scale so the two curves read alike. Pointer, touch or arrow keys pick a reading. */
function Hour({ view, field, color, label }: { view: WebMachine; field: "cpuPercent" | "memoryPercent"; color: string; label: string }) {
  const { t } = useTranslation("machine");
  const runs = useMemo(() => traces(view, field), [view, field]);
  const points = runs.flat();
  // By time, not by index: the curve moves on under a resting pointer.
  const [picked, setPicked] = useState<number | null>(null);
  const start = view.sampledAt - view.history.spanMs;
  const x = (at: number) => Math.min(100, Math.max(0, ((at - start) / view.history.spanMs) * 100));
  const y = (value: number) => 100 - value;
  const path = (run: TracePoint[]) => run.map((point, i) => `${i ? "L" : "M"}${x(point.at).toFixed(2)} ${y(point.value).toFixed(2)}`).join("");
  const nearest = (at: number) => points.reduce<TracePoint | undefined>((best, point) => !best || Math.abs(point.at - at) < Math.abs(best.at - at) ? point : best, undefined);
  const active = picked === null ? undefined : nearest(picked);
  const last = points.at(-1);
  const pick = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width) setPicked(start + ((event.clientX - box.left) / box.width) * view.history.spanMs);
  };
  const step = (event: KeyboardEvent) => {
    const index = active ? points.indexOf(active) : points.length - 1;
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: points.length - 1 }[event.key];
    if (next === undefined || !points.length) return;
    event.preventDefault();
    setPicked(points[Math.min(points.length - 1, Math.max(0, next))]!.at);
  };
  const say = (point: TracePoint) => t("history.point", { time: clock(point.at), value: percent(Math.round(point.value)) });
  const dot = active ?? last;
  return <div className="mt-4">
    <div role="slider" tabIndex={0} aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(dot?.value ?? 0)} aria-valuetext={dot ? say(dot) : t("history.none")}
      onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setPicked(null)} onBlur={() => setPicked(null)} onKeyDown={step}
      className="relative h-16 touch-pan-y rounded-sm outline-offset-4">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" className="absolute inset-0 size-full overflow-visible">
        {[0, 50, 100].map((line) => <line key={line} x1="0" x2="100" y1={line} y2={line} stroke={line === 100 ? "var(--axis)" : "var(--grid)"} strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
        {runs.map((run) => <g key={run[0]!.at}>
          <path d={`${path(run)}L${x(run.at(-1)!.at).toFixed(2)} 100L${x(run[0]!.at).toFixed(2)} 100Z`} fill={color} opacity="0.1" />
          <path d={path(run)} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </g>)}
      </svg>
      {active && <span aria-hidden="true" className="absolute inset-y-0 w-px bg-foreground/25" style={{ left: `${x(active.at)}%` }} />}
      {dot && <span aria-hidden="true" className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card" style={{ left: `${x(dot.at)}%`, top: `${y(dot.value)}%`, background: color }} />}
      {active && <span role="tooltip" className="pointer-events-none absolute bottom-full z-10 mb-1 rounded-md border bg-popover px-2 py-1 text-[11px] whitespace-nowrap tabular-nums shadow-md"
        style={x(active.at) > 50 ? { right: `${100 - x(active.at)}%` } : { left: `${x(active.at)}%` }}>{say(active)}</span>}
    </div>
    <div className={cn(meta, "mt-1.5 flex justify-between")} aria-hidden="true"><span>{t("history.start")}</span><span>{t("history.now")}</span></div>
    {view.history.points.length < 5 && <p className={cn(meta, "mt-1 mb-0")}>{t("history.collecting")}</p>}
  </div>;
}

function Disks({ volumes }: { volumes: WebMachineVolume[] }) {
  const { t } = useTranslation("machine");
  return <Panel title={t("disks.title")}>
    <ul className="m-0 mt-3 list-none space-y-4 p-0">{volumes.map((volume, index) => {
      const full = volumePercent(volume);
      const name = volume.roles.includes("system") ? t("disks.system") : volume.name ?? t("disks.unread");
      return <li key={`${volume.name}-${volume.roles.join()}-${index}`}>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium [overflow-wrap:anywhere]">{name}</span>
          {volume.roles.map((role) => role !== "system" && <Badge key={role} variant="outline" className={QUIET}>{t(`disks.role.${role}`)}</Badge>)}
          {full !== null && full >= FULL_PERCENT && <Badge variant="outline" className={WARN}>{t("disks.nearlyFull")}</Badge>}
          <span className="ml-auto text-[12px] text-muted-foreground tabular-nums">{full === null ? t("unavailable")
            : t("disks.free", { free: bytes(volume.freeBytes!, 1000), total: bytes(volume.totalBytes!, 1000) })}</span>
        </div>
        {full !== null && <div className="mt-2 flex items-center gap-3">
          <Progress value={full} aria-label={t("disks.usedLabel", { name, percent: percent(Math.round(full)) })}
            className={cn("h-1.5", full >= FULL_PERCENT && "bg-warn/20 [&>[data-slot=progress-indicator]]:bg-warn")} />
          <span className={cn(meta, "shrink-0 tabular-nums")}>{t("disks.used", { percent: percent(Math.round(full)) })}</span>
        </div>}
      </li>;
    })}</ul>
  </Panel>;
}

const SORTS = ["cpu", "memory"] as const;
const row = "grid grid-cols-[minmax(0,1fr)_4rem_5.5rem] items-baseline gap-x-3 px-6 max-phone:grid-cols-[minmax(0,1fr)_3rem_4.75rem] max-phone:gap-x-2 max-phone:px-4";

function Processes({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const agent = useAgentName();
  const [by, setBy] = useState<typeof SORTS[number]>("cpu");
  const pill = useId();
  const { processes, tomo, cpu } = value;
  const shown = useMemo(() => sortProcesses(processes ?? [], by), [processes, by]);
  const cell = (column: typeof by) => cn("text-right text-[13px] tabular-nums", column !== by && "text-muted-foreground");
  return <section aria-label={t("processes.title")} className={cn(card, "min-w-0 overflow-hidden pb-2")}>
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-6 pt-4 pb-3 max-phone:px-4">
      <h2 className="eyebrow m-0">{t("processes.title")}</h2>
      {processes && <ToggleGroup type="single" value={by} onValueChange={(next) => next && setBy(next as typeof by)} variant="outline" size="sm" aria-label={t("processes.sortLabel")} className="isolate">
        {SORTS.map((sort, i) => <ToggleGroupItem key={sort} value={sort} className="relative h-7 px-2.5 text-[12px] focus:z-auto focus-visible:z-auto data-[state=on]:bg-transparent">
          {by === sort && <SelectionPill layoutId={pill} selected={sort} className="bg-accent"
            radius={i === 0 ? { topLeft: 9, bottomLeft: 9, topRight: 0, bottomRight: 0 } : { topLeft: 0, bottomLeft: 0, topRight: 9, bottomRight: 9 }} />}
          <span className={selectionContent}>{sort === "cpu" ? t("processes.byCpu") : t("processes.byMemory")}</span></ToggleGroupItem>)}
      </ToggleGroup>}
    </div>
    {!processes ? <p className="m-0 px-6 pb-3 text-[13px] text-muted-foreground max-phone:px-4">{t("processes.unavailable")}</p> : <div role="table" aria-label={t("processes.title")}>
      <div role="row" className={cn(row, meta, "pb-1.5")}><span role="columnheader">{t("processes.name")}</span><span role="columnheader" className="text-right">{t("processes.byCpu")}</span><span role="columnheader" className="text-right">{t("processes.byMemory")}</span></div>
      {tomo && <div role="row" data-testid="machine-tomo" className={cn(row, "bg-primary/[0.07] py-2.5")}>
        <span role="cell" className="text-[13px] font-medium">{t("processes.tomo", { agent })} <span className={cn(meta, "font-normal")}>{t("processes.tomoCount", { count: tomo.count })}</span></span>
        <span role="cell" className={cell("cpu")}>{percent(tomo.cpuPercent)}</span><span role="cell" className={cell("memory")}>{bytes(tomo.memoryBytes, 1024)}</span>
      </div>}
      {shown.map((process) => <div key={process.pid} role="row" data-pid={process.pid} className={cn(row, "py-2")}>
        <ProcessName process={process} />
        <span role="cell" className={cell("cpu")} title={cpu.cores ? t("processes.cpuHint", { percent: percent(process.cpuPercent * cpu.cores) }) : undefined}>{percent(process.cpuPercent)}</span>
        <span role="cell" className={cell("memory")}>{bytes(process.memoryBytes, 1024)}</span>
      </div>)}
    </div>}
  </section>;
}

function ProcessName({ process: { name, kind, session } }: { process: WebMachineProcess }) {
  const { t } = useTranslation("machine");
  const whose = !session ? null : session.kind === "owner" ? t("processes.owner")
    : session.kind === "task" ? session.title ? t("processes.task", { id: session.taskId ?? "", title: session.title }) : session.taskId
    : session.title ?? (session.kind === "group" ? t("processes.group") : t("processes.otherSession"));
  return <div role="cell" className="min-w-0">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="min-w-0 truncate font-mono text-[12.5px]">{name}</span>
      {kind && <Badge variant="secondary" className={cn("rounded-md px-1.5 py-0 text-[11px] font-normal", kind !== "helper" && "bg-primary/10 text-primary")}>{t(`processes.kind.${kind}`)}</Badge>}</div>
    {whose && <p className="mt-0.5 mb-0 truncate text-[12px] text-muted-foreground" title={whose}>{whose}</p>}
  </div>;
}
