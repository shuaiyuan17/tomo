import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { WebMachine, WebMachineProcess, WebMachineVolume } from "../../src/web/protocol.js";
import { Progress } from "@/components/ui/progress";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { formatDate, formatNumber } from "./i18n/format.js";
import { registerNamespace, useTranslation } from "./i18n/index.js";
import { machine as enMachine } from "./i18n/catalogs/en/machine.js";
import { machine as zhMachine } from "./i18n/catalogs/zh-Hans/machine.js";
import { BUSY_PERCENT, bytes, duration, FULL_PERCENT, percent, sortProcesses, traces, volumePercent, type TracePoint } from "./machine.js";
import { useResource } from "./study-data.js";
import { gutter, meta, SectionHeading, Status } from "./study-ui.js";
import { useNow } from "./use-now.js";

registerNamespace("machine", enMachine, zhMachine);

// i18n-dynamic: machine:memory.pressure.*
// i18n-dynamic: machine:disks.role.*
// i18n-dynamic: machine:processes.kind.*

/** How often an open page asks again. */
const POLL_MS = 5_000;
/** With no new reading for this long, the page says its figures are old. */
const STALE_MS = 20_000;

const clock = (at: number) => formatDate(at, { hour: "numeric", minute: "2-digit" });
/** A state or a role in a word, on one step of fill. */
const chip = "rounded-md px-1.5 text-[11.5px] leading-[18px] whitespace-nowrap";
const QUIET = cn(chip, "bg-foreground/[0.07] text-muted-foreground");
const WARN = cn(chip, "bg-warn/[0.13] font-medium text-warn");
const figure = "m-0 text-[24px] leading-8 font-semibold tracking-[-0.02em] tabular-nums";
const thin = "h-[3px] bg-foreground/[0.09]";
const warnBar = "[&>[data-slot=progress-indicator]]:bg-warn";
const alarmBar = "[&>[data-slot=progress-indicator]]:bg-destructive";

/**
 * The Study's Machine page: how busy the machine Tomo runs on is, and with
 * what. Read-only. It polls while it is on screen and the tab is visible;
 * the server reads processes and disks only when asked (src/machine/monitor.ts).
 */
export function Machine({ reload }: { reload: number }) {
  const { t } = useTranslation("machine");
  const [resource, refetch] = useResource<WebMachine>("/machine", reload, { keepLast: true });
  useEffect(() => {
    const ask = () => { if (!document.hidden) refetch(); };
    const timer = setInterval(ask, POLL_MS);
    document.addEventListener("visibilitychange", ask);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", ask); };
  }, [refetch]);
  const value = resource.state === "ready" ? resource.value : undefined;
  return <Status resource={resource}>{value && <div className="viz space-y-[22px]">
    <p className={cn(gutter, "mt-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] leading-5 text-muted-foreground")}>
      <span>{value.uptimeSeconds === null ? t("uptimeUnknown") : t("uptime", { duration: duration(value.uptimeSeconds) })}</span>
      <Freshness value={value} />
    </p>
    {/* Side by side only where each curve keeps enough width to be read. */}
    <div className="grid grid-cols-1 gap-x-8 gap-y-[22px] @min-[500px]/study:grid-cols-2">
      <Cpu value={value} />
      <Memory value={value} />
    </div>
    <Disks volumes={value.volumes} />
    <Processes value={value} />
    <p className={cn(meta, gutter, "m-0")}>{t("refreshNote")}</p>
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
  return <span role="status" className={WARN}>{t("stale", { time: clock(got.current.at) })}</span>;
}

/** One figure of the machine: its name with its state beside it, then the figure, its meter, its caption and its hour. */
function Gauge({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return <section aria-label={title} className="min-w-0">
    <SectionHeading note={note}>{title}</SectionHeading>
    <div className={gutter}>{children}</div>
  </section>;
}

function Cpu({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const { cpu, load } = value;
  const one = (n: number) => formatNumber(n, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  const busy = cpu.percent !== null && cpu.percent >= BUSY_PERCENT;
  return <Gauge title={t("cpu.title")} note={busy && <span className="shrink-0 text-warn">{t("cpu.busy")}</span>}>
    <p className={figure} data-testid="machine-cpu">{cpu.percent === null ? <Missing /> : percent(Math.round(cpu.percent))}</p>
    {cpu.percent === null ? <NoMeter />
      : <Progress value={Math.min(100, cpu.percent)} aria-label={t("cpu.meter")} className={cn(thin, "mt-1.5 [&>[data-slot=progress-indicator]]:bg-(--series-1)", busy && warnBar)} />}
    <p className={cn(meta, "mt-2 mb-0 flex flex-wrap gap-x-1.5 tabular-nums")}>
      {cpu.cores !== null && <><span>{t("cpu.cores", { count: cpu.cores })}</span><span aria-hidden="true">·</span></>}
      <span title={load ? t("cpu.loadHint") : undefined}>{load ? t("cpu.load", { one: one(load[0]), five: one(load[1]), fifteen: one(load[2]) }) : t("cpu.noLoad")}</span>
    </p>
    <Hour view={value} field="cpuPercent" color="var(--series-1)" label={t("history.cpuLabel")} />
  </Gauge>;
}

function Memory({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const { memory, swap } = value;
  const level = memory.pressure ?? "unknown";
  const known = memory.usedBytes !== null && memory.totalBytes !== null && memory.totalBytes > 0;
  return <Gauge title={t("memory.title")} note={<span className={cn("shrink-0", level === "critical" ? "text-destructive" : level === "warning" && "text-warn")}>{t(`memory.pressure.${level}`)}</span>}>
    <p className={figure} data-testid="machine-memory">{memory.usedBytes === null || memory.totalBytes === null ? <Missing />
      : <>{bytes(memory.usedBytes, 1024)} <span className="text-[13px] leading-none font-normal tracking-normal text-muted-foreground">/ {bytes(memory.totalBytes, 1024)}</span></>}</p>
    {!known ? <NoMeter /> : <Progress value={Math.min(100, memory.usedBytes! / memory.totalBytes! * 100)} aria-label={t("memory.meter")}
      className={cn(thin, "mt-1.5 [&>[data-slot=progress-indicator]]:bg-(--series-3)", level === "warning" && warnBar, level === "critical" && alarmBar)} />}
    <p className={cn(meta, "mt-2 mb-0 tabular-nums")}>{!swap ? t("memory.swapUnknown") : swap.totalBytes === 0 ? t("memory.noSwap")
      : t("memory.swap", { used: bytes(swap.usedBytes, 1024), total: bytes(swap.totalBytes, 1024) })}</p>
    <Hour view={value} field="memoryPercent" color="var(--series-3)" label={t("history.memoryLabel")} />
  </Gauge>;
}

/** The empty track of a figure the machine does not give: the two figures' curves stay on one line. */
function NoMeter() {
  return <div aria-hidden="true" className={cn(thin, "mt-1.5 rounded-full")} />;
}

function Missing() {
  const { t } = useTranslation("machine");
  return <span className="text-[15px] leading-none font-normal tracking-normal text-muted-foreground">{t("unavailable")}</span>;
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
  return <div className="mt-3.5">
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
      {dot && <span aria-hidden="true" className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background" style={{ left: `${x(dot.at)}%`, top: `${y(dot.value)}%`, background: color }} />}
      {active && <span role="tooltip" className="pointer-events-none absolute bottom-full z-10 mb-1 rounded-md bg-popover px-2 py-1 text-[11.5px] whitespace-nowrap tabular-nums shadow-md"
        style={x(active.at) > 50 ? { right: `${100 - x(active.at)}%` } : { left: `${x(active.at)}%` }}>{say(active)}</span>}
    </div>
    <div className={cn(meta, "mt-1.5 flex justify-between")} aria-hidden="true"><span>{t("history.start")}</span><span>{t("history.now")}</span></div>
    {view.history.points.length < 5 && <p className={cn(meta, "mt-1 mb-0")}>{t("history.collecting")}</p>}
  </div>;
}

function Disks({ volumes }: { volumes: WebMachineVolume[] }) {
  const { t } = useTranslation("machine");
  return <section aria-label={t("disks.title")} className="min-w-0">
    <SectionHeading>{t("disks.title")}</SectionHeading>
    <ul className="m-0 list-none p-0">{volumes.map((volume, index) => {
      const full = volumePercent(volume);
      const name = volume.roles.includes("system") ? t("disks.system") : volume.name ?? t("disks.unread");
      const nearlyFull = full !== null && full >= FULL_PERCENT;
      return <li key={`${volume.name}-${volume.roles.join()}-${index}`} className="px-3 py-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{name}</span>
          {volume.roles.map((role) => role !== "system" && <span key={role} className={QUIET}>{t(`disks.role.${role}`)}</span>)}
          {nearlyFull && <span className={WARN}>{t("disks.nearlyFull")}</span>}
          <span className={cn(meta, "ml-auto tabular-nums")}>{full === null ? t("unavailable")
            : t("disks.free", { free: bytes(volume.freeBytes!, 1000), total: bytes(volume.totalBytes!, 1000) })}</span>
        </div>
        {full !== null && <div className="mt-1.5 flex items-center gap-3">
          <Progress value={full} aria-label={t("disks.usedLabel", { name, percent: percent(Math.round(full)) })} className={cn(thin, nearlyFull && warnBar)} />
          <span className={cn(meta, "w-[4.25rem] shrink-0 text-right tabular-nums", nearlyFull && "text-warn")}>{t("disks.used", { percent: percent(Math.round(full)) })}</span>
        </div>}
      </li>;
    })}</ul>
  </section>;
}

const SORTS = ["cpu", "memory"] as const;
/** One line of the table; the lines between rows are the table's own. */
const line = "grid grid-cols-[minmax(0,1fr)_4rem_5.5rem] items-baseline gap-x-3 max-phone:grid-cols-[minmax(0,1fr)_3rem_4.75rem] max-phone:gap-x-2";

function Processes({ value }: { value: WebMachine }) {
  const { t } = useTranslation("machine");
  const agent = useAgentName();
  const [by, setBy] = useState<typeof SORTS[number]>("cpu");
  const pill = useId();
  const { processes, tomo, cpu } = value;
  const shown = useMemo(() => sortProcesses(processes ?? [], by), [processes, by]);
  const cell = (column: typeof by) => cn("text-right text-[13px] tabular-nums", column !== by && "text-muted-foreground");
  return <section aria-label={t("processes.title")} className="min-w-0">
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1 pr-3">
      <SectionHeading className="mb-0">{t("processes.title")}</SectionHeading>
      {processes && <ToggleGroup type="single" value={by} onValueChange={(next) => next && setBy(next as typeof by)} aria-label={t("processes.sortLabel")} className="isolate rounded-lg bg-foreground/[0.05] p-0.5">
        {SORTS.map((sort) => <ToggleGroupItem key={sort} value={sort}
          className="relative h-6 rounded-[6px]! px-2.5 text-[12px] font-normal text-muted-foreground focus:z-auto focus-visible:z-auto hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:font-medium data-[state=on]:text-foreground pointer-coarse:h-8">
          {by === sort && <SelectionPill layoutId={pill} selected={sort} radius={6} className={thumb} />}
          <span className={selectionContent}>{sort === "cpu" ? t("processes.byCpu") : t("processes.byMemory")}</span></ToggleGroupItem>)}
      </ToggleGroup>}
    </div>
    {!processes ? <p className={cn(gutter, "m-0 mt-1 text-[13px] leading-5 text-muted-foreground")}>{t("processes.unavailable")}</p> : <div role="table" aria-label={t("processes.title")} className="mx-3 mt-1 divide-y divide-foreground/[0.08]">
      <div role="row" className={cn(line, meta, "pb-1.5")}><span role="columnheader">{t("processes.name")}</span><span role="columnheader" className="text-right">{t("processes.byCpu")}</span><span role="columnheader" className="text-right">{t("processes.byMemory")}</span></div>
      {tomo && <div role="row" data-testid="machine-tomo" className={cn(line, "py-2")}>
        <span role="cell" className="text-[13px] leading-5 font-medium">{t("processes.tomo", { agent })} <span className={cn(meta, "font-normal")}>{t("processes.tomoCount", { count: tomo.count })}</span></span>
        <span role="cell" className={cn(cell("cpu"), "font-medium")}>{percent(tomo.cpuPercent)}</span><span role="cell" className={cn(cell("memory"), "font-medium")}>{bytes(tomo.memoryBytes, 1024)}</span>
      </div>}
      {shown.map((process) => <div key={process.pid} role="row" data-pid={process.pid} className={cn(line, "py-2")}>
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
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5"><span className="min-w-0 truncate font-mono text-[12.5px] leading-5">{name}</span>
      {kind && <span className={kind === "helper" ? QUIET : cn(chip, "bg-primary/[0.12] text-primary")}>{t(`processes.kind.${kind}`)}</span>}</div>
    {whose && <p className={cn(meta, "m-0 truncate")} title={whose}>{whose}</p>}
  </div>;
}
