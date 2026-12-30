import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import { i18n } from "./i18n/index.js";
import { formatCompact, formatDate, formatNumber } from "./i18n/format.js";

/**
 * How long a polling Study page waits for one read: longer than the server's
 * RPC_TIMEOUT_MS (20 s), so a first load still gets the page the server falls back to.
 */
export const POLL_DEADLINE_MS = 25_000;

// i18n-dynamic: study:page.*

/**
 * The Study's pages, as its index lists them: what the agent keeps, what belongs to the conversation
 * picked in the sidebar, what runs, and what is set up.
 */
export const STUDY_GROUPS = [
  { key: "agent", pages: ["todos", "memory", "files", "skills"] },
  { key: "conversation", pages: ["context", "model"] },
  { key: "running", pages: ["cron", "cost", "machine"] },
  { key: "setup", pages: ["mcp", "groups", "config"] },
] as const;
export type StudyPage = typeof STUDY_GROUPS[number]["pages"][number];
export const STUDY_PAGES: readonly StudyPage[] = STUDY_GROUPS.flatMap((group) => [...group.pages]);
const STUDY_LABELS = {
  todos: "study:page.todos", memory: "study:page.memory", files: "study:page.files", context: "study:page.context", model: "study:page.model",
  cost: "study:page.cost", cron: "study:page.cron", mcp: "study:page.mcp", skills: "study:page.skills", machine: "study:page.machine", groups: "study:page.groups", config: "study:page.config",
} as const satisfies Record<StudyPage, string>;
/** The pages the index, the page menu and the palette name: Project files only once there is a project to have some. */
export function studyPagesShown<P extends StudyPage>(pages: readonly P[], projects: readonly unknown[] = []): P[] {
  return pages.filter((page) => page !== "files" || projects.length > 0);
}
/** A Study page's name in the active locale. */
export function studyLabel(page: StudyPage): string { return i18n.t(STUDY_LABELS[page]); }

/** `#study/<page>[/<item>]`: the Study is linkable and the back button leaves it. */
// The item: an id, or a percent-encoded memory path (encodeURIComponent's alphabet).
const STUDY_HASH = /^#study(?:\/([a-z]+)(?:\/([A-Za-z0-9_.~%!'()*-]{1,600}))?)?$/;
export function viewFromHash(hash: string): StudyPage | null {
  const match = STUDY_HASH.exec(hash);
  if (!match) return null;
  return (STUDY_PAGES as readonly string[]).includes(match[1] ?? "") ? match[1] as StudyPage : "todos";
}
/** The item a Study link points at (`#study/cron/<jobId>`), if any. */
export function focusFromHash(hash: string): string | null {
  const match = STUDY_HASH.exec(hash);
  return match && viewFromHash(hash) === match[1] ? match[2] ?? null : null;
}

/** The Study page the hash names (null: not in the Study), a way to go to one, and the item to focus. */
export function useStudyRoute(): [StudyPage | null, (page: StudyPage | null) => void, string | null] {
  const [page, setPage] = useState(() => viewFromHash(window.location.hash));
  const [focus, setFocus] = useState(() => focusFromHash(window.location.hash));
  useEffect(() => {
    const update = () => { setPage(viewFromHash(window.location.hash)); setFocus(focusFromHash(window.location.hash)); };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  const go = (next: StudyPage | null) => {
    window.location.hash = next ? `study/${next}` : "";
    if (!next) history.replaceState(null, "", window.location.pathname + window.location.search);
    setPage(next); setFocus(null);
  };
  return [page, go, focus];
}
/**
 * Link to one memory file in the Study's Memory tab; the tab alone for a file
 * under private/ (the Study does not open those) or a path too long to link.
 */
export function memoryFileHash(path: string): string {
  const rel = path.replace(/^\/+/, "");
  if (/^private(?:\/|$)/i.test(rel)) return "#study/memory";
  let encoded: string;
  // A lone surrogate (a path clipped through an emoji) cannot be encoded: the tab alone.
  try { encoded = encodeURIComponent(rel); } catch { return "#study/memory"; }
  return encoded.length <= 600 ? `#study/memory/${encoded}` : "#study/memory";
}
/** The memory path a `#study/memory/<path>` focus names, or null. */
export function memoryPathFromFocus(focus: string | null | undefined): string | null {
  if (!focus) return null;
  try { return decodeURIComponent(focus); } catch { return null; }
}
/** Link to one cron job in the Study's Cron tab. */
export function cronJobHash(id: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? `#study/cron/${id}` : "#study/cron";
}

export type Resource<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "error"; code: string };

const LOADING = { state: "loading" } as const;

/**
 * One GET, re-run when `path` or `reload` changes. The server serialises disk
 * inspections across clients (429 inspection_busy): that is retried a few
 * times rather than shown as an error. A result belongs to the path it was
 * read from: reading the same path again keeps it on screen until the new one
 * lands, while a different path (another range, day or file) shows loading,
 * never the previous path's figures under the new one's label.
 *
 * `keepLast`, for a page that polls: a failed refetch keeps showing the last
 * good answer instead of the error (unmounting would lose what the owner was
 * typing), and a refetch while one is still under way runs once after it
 * rather than cancelling it (a slow answer would otherwise never land).
 * A stalled poll must release the queued refresh.
 */
export function useResource<T>(path: string | null, reload = 0, { keepLast = false }: { keepLast?: boolean } = {}): [Resource<T>, () => void] {
  const [entry, setEntry] = useState<{ path: string | null; resource: Resource<T> }>({ path, resource: LOADING });
  const [local, setLocal] = useState(0);
  const inFlight = useRef(false);
  const again = useRef(false);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    inFlight.current = true;
    controller.signal.addEventListener("abort", () => { inFlight.current = false; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A refetch asked for meanwhile runs once this one is done.
    const settled = () => { inFlight.current = false; if (again.current) { again.current = false; setLocal((value) => value + 1); } };
    setEntry((old) => old.path === path && old.resource.state === "ready" ? old : { path, resource: LOADING });
    const run = (attempt: number) => {
      const request = new AbortController();
      const end = () => request.abort();
      controller.signal.addEventListener("abort", end);
      const deadline = keepLast ? setTimeout(end, POLL_DEADLINE_MS) : undefined;
      api<T>(path, { signal: request.signal }).finally(() => { clearTimeout(deadline); controller.signal.removeEventListener("abort", end); }).then((value) => {
        if (!controller.signal.aborted) { settled(); setEntry({ path, resource: { state: "ready", value } }); }
      }, (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.code === "inspection_busy" && attempt < 5) { timer = setTimeout(() => run(attempt + 1), 300 * (attempt + 1)); return; }
        settled();
        const failed: Resource<T> = { state: "error", code: error instanceof ApiError ? error.code : "unavailable" };
        setEntry((old) => keepLast && old.path === path && old.resource.state === "ready" ? old : { path, resource: failed });
      });
    };
    run(0);
    return () => { controller.abort(); again.current = false; clearTimeout(timer); };
  }, [path, reload, local, keepLast]);
  const refetch = useCallback(() => {
    if (keepLast && inFlight.current) again.current = true;
    else setLocal((value) => value + 1);
  }, [keepLast]);
  return [entry.path === path ? entry.resource : LOADING, refetch];
}

export function useRestartPolling(refetch: () => void) {
  const [restartedAt, setRestartedAt] = useState<number | null>(null);
  useEffect(() => {
    if (restartedAt === null) return;
    const timers = [4_000, 9_000, 16_000, 30_000].map((ms) => setTimeout(refetch, ms));
    timers.push(setTimeout(() => setRestartedAt(null), 31_000));
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, [restartedAt, refetch]);
  return { restarting: restartedAt !== null, onRestarted: () => setRestartedAt(Date.now()) };
}

/**
 * A time in the Study: "8:36 PM" today, else "Dec 9, 8:36 PM" (the year when
 * it is not this one). The hour is `numeric`, like every other time in the
 * app (never "08:36 PM"), in the locale's own hour cycle. `locale` is for tests.
 */
export function formatWhen(ms: number | null | undefined, now = Date.now(), locale?: string): string {
  if (!ms) return "—";
  const date = new Date(ms);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? formatDate(date, { hour: "numeric", minute: "2-digit" }, locale)
    : formatDate(date, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(date.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) }, locale);
}

export function formatTokens(value: number): string {
  return value >= 10_000 ? formatCompact(value, value >= 100_000 ? 0 : 1) : formatNumber(value);
}
