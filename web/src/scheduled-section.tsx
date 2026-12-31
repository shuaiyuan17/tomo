import { memo, useEffect, useMemo, useState } from "react";
import { CalendarClock, ChevronRight, Repeat } from "lucide-react";
import type { WebCronJob } from "../../src/web/protocol.js";
import { isTaskSessionKey } from "../../src/sessions/keys.js";
import { Button } from "@/components/ui/button";
import { SCHEDULED_LIMIT, formatUntil, upcomingJobs } from "./scheduled.js";
import { FoldingGroup, useGroupClosed } from "./rail-group.js";
import { cronJobHash, useResource } from "./study-data.js";
import { useTranslation } from "./i18n/index.js";

/** Re-read /cron at least this often while the rail is open (writes from the Study or the CLI emit no event). */
const REFRESH_MS = 60_000;

/**
 * The next few enabled cron jobs, under the Tasks list. Same data and the
 * same visibility as the Study's Cron tab (the owner's whole schedule).
 * Read-only: a row opens that job in the Study. Hidden when nothing is scheduled.
 */
export const ScheduledSection = memo(function ScheduledSection({ revision, onNavigate }: { revision: number; onNavigate?: () => void }) {
  const { t } = useTranslation("tasks");
  const [tick, setTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      setNow(Date.now());
      setTick((value) => value + 1);
    };
    const timer = setInterval(refresh, REFRESH_MS);
    const onVisibility = () => { if (!document.hidden) setNow(Date.now()); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVisibility); };
  }, []);
  const [resource] = useResource<{ jobs: WebCronJob[] }>("/cron", revision + tick);
  const all = useMemo(() => (resource.state === "ready" ? upcomingJobs(resource.value.jobs, Infinity) : []), [resource]);
  const jobs = all.slice(0, SCHEDULED_LIMIT);
  const [closed, setClosed] = useGroupClosed("scheduled");
  if (!jobs.length) return null;
  const go = (hash: string) => { window.location.hash = hash; onNavigate?.(); };
  return <section className="mt-4" aria-labelledby="rail-group-scheduled"><FoldingGroup id="scheduled" label={t("scheduled.heading")} fold={{ closed, onClosed: setClosed, count: all.length }}><div className="pr-2.5">
    <ul className="m-0 list-none space-y-0.5 p-0">{jobs.map((job) => {
      const oneShot = job.schedule.kind === "at" || job.deleteAfterRun;
      const Icon = oneShot ? CalendarClock : Repeat;
      return <li key={job.id}>
        <button type="button" data-press="row" onClick={() => go(cronJobHash(job.id))} title={isTaskSessionKey(job.sessionKey) ? job.scheduleLabel : `${job.scheduleLabel}\n${job.sessionKey}`}
          className="block w-full cursor-pointer rounded-md px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-offset-0">
          <span className="block text-ui font-medium [overflow-wrap:anywhere]">{job.name}</span>
          <span className="mt-0.5 flex items-center gap-1.5 text-meta text-muted-foreground">
            <time dateTime={new Date(job.nextRunAt!).toISOString()} className="tabular-nums">{formatUntil(job.nextRunAt!, now)}</time>
            <span aria-hidden="true">·</span>
            <Icon className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" /><span>{oneShot ? t("scheduled.once") : t("scheduled.repeats")}</span>
          </span>
        </button>
      </li>;
    })}</ul>
    <Button variant="quiet" size="sm" onClick={() => go("#study/cron")}
      className="mt-1 gap-1 px-2.5 text-meta">{t("scheduled.viewAll")}<ChevronRight className="size-3.5" /></Button>
  </div></FoldingGroup></section>;
});
