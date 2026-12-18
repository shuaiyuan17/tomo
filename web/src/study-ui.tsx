import type { ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import type { WebBootstrap } from "./api.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Empty as EmptyCard, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Resource } from "./study-data.js";
import { useTranslation } from "./i18n/index.js";
import { useWaitShown } from "./motion.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:error.*

/** What the Study's pages share: card and caption styles, a resource's loading / error state, an empty card, and what a write needs. */

export const card = "rounded-xl border bg-card shadow-(--shadow-card)";
export const meta = "text-[11px] tracking-[0.02em] text-muted-foreground";

const ERRORS: Record<string, "error.memory_not_found" | "error.memory_limit" | "error.memory_invalid_path" | "error.cron_unavailable" | "error.config_invalid" | "error.config_unavailable" | "error.session_not_found" | "error.request_limit"> = {
  memory_not_found: "error.memory_not_found", memory_limit: "error.memory_limit",
  memory_invalid_path: "error.memory_invalid_path", cron_unavailable: "error.cron_unavailable",
  config_invalid: "error.config_invalid", config_unavailable: "error.config_unavailable",
  session_not_found: "error.session_not_found", request_limit: "error.request_limit",
};

/** Default structured skeleton while a Study resource loads (delayed by `motion-wait` so quick reads never flash). */
export function StudyListSkeleton({ rows = 3 }: { rows?: number }) {
  const { t } = useTranslation("common");
  return <div className="motion-wait space-y-3" role="status">
    <span className="sr-only">{t("state.loading")}</span>
    {Array.from({ length: rows }, (_, i) => <div key={i} aria-hidden="true" className={cn(card, "px-5 py-4")}>
      <div className="flex items-center gap-2.5">
        <Skeleton className="h-4 w-36" />
        <Skeleton className="h-4 w-14 rounded-md" />
      </div>
      <Skeleton className="mt-2.5 h-3 w-56 max-w-full" />
      <Skeleton className="mt-3 h-3 w-3/4" />
    </div>)}
  </div>;
}

/** A resource's skeleton while it loads, then what it holds (or why not): faded in when the skeleton had shown (useWaitShown). */
export function Status({ resource, empty, skeleton, children }: { resource: Resource<unknown>; empty?: ReactNode; skeleton?: ReactNode; children?: ReactNode }) {
  const { t } = useTranslation(["study", "common"]);
  const fade = useWaitShown(resource.state === "loading");
  if (resource.state === "loading") return <>{skeleton ?? <StudyListSkeleton />}</>;
  const shown = resource.state === "error" ? <Alert variant="destructive">
    <AlertCircle aria-hidden="true" />
    <AlertDescription>{ERRORS[resource.code] ? t(ERRORS[resource.code]!) : t("error.other")}</AlertDescription>
  </Alert> : <>{empty ?? children}</>;
  return <div className={fade ? "motion-fade" : undefined}>{shown}</div>;
}

export function Empty({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return <EmptyCard className={card}>
    <EmptyHeader>
      {icon && <EmptyMedia variant="icon">{icon}</EmptyMedia>}
      <EmptyDescription>{children}</EmptyDescription>
    </EmptyHeader>
  </EmptyCard>;
}

/** What a Study write needs: the page's bootstrap (CSRF token, daemon epoch) and a way to refresh it. */
export interface Mutator { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>; live: boolean }
