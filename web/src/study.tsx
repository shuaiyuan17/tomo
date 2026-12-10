import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight, FileText, Folder, Lock, MessageSquare, Plug, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { ApiError, mutate } from "./api.js";
import type { WebConfigField, WebConfigView, WebContext, WebMcpOAuthState, WebMcpReconnectResult, WebMcpView, WebMemoryFile, WebMemorySearch, WebMemoryTree,
  WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { INTRO_TITLE_AT, useIntro } from "./intro.js";
import { useAgentName } from "./agent-name.js";
import { Text } from "./markdown.js";
import { ContextView } from "./context-page.js";
import { CostPage } from "./cost-page.js";
import { Todos } from "./study-todos.js";
import { Cron } from "./study-cron.js";
import { ModelPage } from "./study-model.js";
import { formatWhen, memoryPathFromFocus, studyLabel, STUDY_PAGES, useResource, type StudyPage } from "./study-data.js";
import { i18n, Trans, useTranslation } from "./i18n/index.js";
import { deferred, say, type Message } from "./i18n/message.js";

import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";
import { LanguageSetting } from "./language-setting.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:intro.*
// i18n-dynamic: study:mcp.status.*
// i18n-dynamic: study:mcp.oauth.*
// i18n-dynamic: study:mcp.reconnect.*


const INTRO = {
  todos: "intro.todos", memory: "intro.memory", context: "intro.context", model: "intro.model",
  cost: "intro.cost", cron: "intro.cron", mcp: "intro.mcp", config: "intro.config",
} as const satisfies Record<StudyPage, string>;

export function Study({ page, onPage, session, reload, inert, mutator, focus, cronRevision = 0 }: { page: StudyPage; onPage: (page: StudyPage) => void; session?: WebSession; reload: number; inert?: boolean; mutator: Mutator;
  /** An item to scroll to and highlight (`#study/cron/<jobId>`). */ focus?: string | null; cronRevision?: number }) {
  const [local, setLocal] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Before the new page paints: it opens at its top, never for a frame at the old page's scroll.
  useLayoutEffect(() => { if (panelRef.current) panelRef.current.scrollTop = 0; }, [page]);
  // The icon turns once and stops where it started (at the end of a turn, not halfway: plan-usage.tsx does the same).
  // A click during a turn asks for one more.
  const spinAgain = useRef(false);
  const triggerRefresh = () => {
    setLocal((v) => v + 1);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (refreshing) spinAgain.current = true;
    setRefreshing(true);
  };
  const agent = useAgentName();
  const { t, i18n: language } = useTranslation(["study", "common"]);
  const key = reload + local;
  // Gliding underline indicator + dynamic horizontal scroll-edge fades for the tab strip.
  const listRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({ left: 0, width: 0, ready: false });
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const measureFade = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const maxScroll = list.scrollWidth - list.clientWidth;
    const left = list.scrollLeft > 2;
    const right = maxScroll > 2 && list.scrollLeft < maxScroll - 2;
    setFade((old) => (old.left === left && old.right === right ? old : { left, right }));
  }, []);
  const measureTabs = useCallback((animate = true) => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (active) {
      setIndicator((old) => {
        const next = { left: active.offsetLeft + 6, width: Math.max(0, active.offsetWidth - 12), ready: animate ? old.ready : false };
        return old.left === next.left && old.width === next.width && old.ready === (animate || old.ready)
          ? old : { ...next, ready: animate && old.width > 0 };
      });
    }
    measureFade();
  }, [measureFade]);
  useLayoutEffect(() => {
    measureTabs(true);
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureTabs(false));
    observer.observe(list);
    return () => observer.disconnect();
  }, [page, language.language, measureTabs]);
  // A page opened from elsewhere (a link, the palette) may sit past the strip's edge on a phone:
  // bring its tab in, sideways only, so the page itself never moves.
  useLayoutEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!list || !active) return;
    const start = active.offsetLeft - 32, end = active.offsetLeft + active.offsetWidth + 32;
    if (start < list.scrollLeft) list.scrollLeft = Math.max(0, start);
    else if (end > list.scrollLeft + list.clientWidth) list.scrollLeft = end - list.clientWidth;
  }, [page]);
  const fadeMask = fade.left && fade.right
    ? "[mask-image:linear-gradient(to_right,transparent,black_2rem,black_calc(100%-2rem),transparent)]"
    : fade.right ? "[mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)]"
    : fade.left ? "[mask-image:linear-gradient(to_right,transparent,black_2rem)]" : undefined;
  // The page rises in with the entrance when the Study is what the page opened on (its chunk there in the first moment).
  const intro = useIntro(true);
  const tabsIntro = useIntro(true, INTRO_TITLE_AT, "title");
  return <main id="study" tabIndex={-1} inert={inert} className="mx-auto flex min-h-0 w-full max-w-[1040px] min-w-0 flex-1 flex-col px-10 pt-2 max-overlay:px-6 max-[800px]:px-5 max-phone:px-4 max-phone:pt-1">
    {/* The top bar names the Study; the tabs name the page. No title block or description above them. */}
    <h1 className="sr-only">{studyLabel(page)}</h1>
    <Tabs value={page} onValueChange={(value) => onPage(value as StudyPage)} className="min-h-0 flex-1 gap-0">
      <div {...tabsIntro} className={cn("flex items-center gap-2 border-b", tabsIntro.className)}>
      <TabsList ref={listRef} variant="line" aria-label={t("sections")} onScroll={measureFade}
        className={cn("relative min-w-0 flex-1 justify-start overflow-x-auto overflow-y-hidden overscroll-x-contain touch-pan-x pb-1 [scrollbar-width:none]", fadeMask)}>
        {STUDY_PAGES.map((value) => <Tip key={value} label={t(INTRO[value], { agent })} side="bottom">
          <span className="inline-flex">
            <TabsTrigger value={value}
              className={cn("h-8 rounded-md px-2.5 text-[13px] font-medium hover:bg-foreground/[0.06] data-[state=active]:text-foreground",
                indicator.width === 0 && "after:pointer-events-none after:absolute after:inset-x-1.5 after:-bottom-1 after:h-[2px] after:rounded-full after:bg-transparent data-[state=active]:after:bg-primary")}>
              {studyLabel(value)}</TabsTrigger>
          </span>
        </Tip>)}
        {indicator.width > 0 && <span aria-hidden="true" data-slot="tabs-indicator"
          className={cn("pointer-events-none absolute bottom-0 left-0 h-[2px] origin-left rounded-full bg-primary",
            indicator.ready && "transition-[transform,width] duration-[200ms] ease-[var(--ease-soft)]")}
          style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }} />}
      </TabsList>
      <Tip label={t("refresh")} side="bottom">
        <Button variant="ghost" size="icon" className="mb-1 size-8 shrink-0 rounded-lg text-muted-foreground max-phone:size-9 pointer-coarse:size-9 hover:bg-foreground/[0.07] hover:text-foreground [&_svg:not([class*='size-'])]:size-4" aria-label={t("refresh")} onClick={triggerRefresh}><RefreshCw strokeWidth={1.75} className={cn(refreshing && "animate-spin")} onAnimationIteration={() => { if (spinAgain.current) spinAgain.current = false; else setRefreshing(false); }} /></Button>
      </Tip>
      </div>
      <div ref={panelRef} {...intro} className={cn("min-h-0 flex-1 overflow-y-auto pt-5 pb-10 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]", intro.className)} role="tabpanel" aria-label={studyLabel(page)}>
        {page === "todos" && <Todos reload={key} />}
        {page === "memory" && <Memory reload={key} focus={focus ?? null} />}
        {page === "context" && <Context session={session} reload={key} />}
        {page === "model" && <ModelPage session={session} reload={key} mutator={mutator} />}
        {page === "cost" && <CostPage reload={key} focus={focus ?? null} />}
        {page === "cron" && <Cron reload={key + cronRevision} mutator={mutator} focus={focus ?? null} />}
        {page === "mcp" && <Mcp reload={key} mutator={mutator} ownerId={mutator.bootstrap?.ownerId} />}
        {page === "config" && <Config reload={key} />}
      </div>
    </Tabs>
  </main>;
}

/** `focus`: a file a link opened (`#study/memory/<path>`, from an activity card). */
function Memory({ reload, focus }: { reload: number; focus: string | null }) {
  const { t } = useTranslation(["study", "common"]);
  const [tree] = useResource<WebMemoryTree>("/memory/tree", reload);
  const linked = memoryPathFromFocus(focus);
  const [selected, setSelected] = useState<string | null>(linked);
  useEffect(() => { if (linked) setSelected(linked); }, [linked]);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [file] = useResource<WebMemoryFile>(selected ? `/memory/file?path=${encodeURIComponent(selected)}` : null, reload);
  // The last file read stays on screen, dimmed, while the next one loads, so a click in the tree
  // doesn't drop the page to a short skeleton and back.
  const [lastFile, setLastFile] = useState<WebMemoryFile | null>(null);
  if (file.state === "ready" && lastFile !== file.value) setLastFile(file.value);
  const shownFile = file.state === "ready" ? file.value : file.state === "loading" ? lastFile : null;
  const [search] = useResource<WebMemorySearch>(query ? `/memory/search?q=${encodeURIComponent(query)}` : null, reload);
  const entries = useMemo(() => tree.state === "ready" ? tree.value.entries : [], [tree]);
  useEffect(() => {
    if (!selected && entries.some((e) => e.path === "MEMORY.md")) setSelected("MEMORY.md");
  }, [entries, selected]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const visible = useMemo(() => {
    if (query || collapsed.size === 0) return entries;
    return entries.filter((entry) => !entry.path.split("/").slice(0, -1).some((_, i, parts) => collapsed.has(parts.slice(0, i + 1).join("/"))));
  }, [entries, collapsed, query]);
  const submit = (event: FormEvent) => { event.preventDefault(); setQuery(draft.trim()); };
  if (tree.state === "ready" && tree.value.missing) return <Empty icon={<FileText strokeWidth={1.75} />}>{t("memory.missing")}</Empty>;
  return <div className="grid min-h-0 grid-cols-[260px_minmax(0,1fr)] gap-6 max-[900px]:grid-cols-1">
    <div className="flex min-w-0 flex-col gap-3">
      <form onSubmit={submit} role="search">
        <label htmlFor="memory-search" className="sr-only">{t("memory.search")}</label>
        <InputGroup>
          <InputGroupAddon align="inline-start"><Search strokeWidth={1.75} aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput id="memory-search" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t("memory.search")} maxLength={200}
            className="px-2 text-[13px] md:text-[13px]" />
          {query && <InputGroupAddon align="inline-end">
            <Tip label={t("memory.clearSearch")}>
              <InputGroupButton aria-label={t("memory.clearSearch")} onClick={() => { setDraft(""); setQuery(""); }}><X /></InputGroupButton>
            </Tip>
          </InputGroupAddon>}
        </InputGroup>
      </form>
      <div className={cn(card, "min-h-0 overflow-hidden")}>
        {/* Radix lays its content out as a table that grows to the longest name; held to the card's width, a row
            (and its highlight) stays inside and a long name ends in an ellipsis. */}
        <ScrollArea data-memory-tree className="h-[min(560px,calc(100dvh-340px))] max-[900px]:h-64 [&_[data-slot=scroll-area-viewport]>div]:block!">
          <div className="p-2">
            {query ? <Status resource={search} empty={search.state === "ready" && !search.value.results.length ? <p className="m-2 text-[13px] text-muted-foreground">{t("memory.noMatches")}</p> : undefined}>
              <ul className="m-0 list-none space-y-0.5 p-0">{search.state === "ready" && search.value.results.map((hit, i) =>
                <li key={`${hit.path}:${hit.line}:${i}`}><button type="button" onClick={() => setSelected(hit.path)}
                  className={cn("block w-full rounded-lg px-2.5 py-2 text-left hover:bg-foreground/[0.06]", selected === hit.path && "bg-foreground/[0.06]")}>
                  <span className={cn(meta, "block truncate")} title={hit.path}>{hit.path}:{hit.line}</span>
                  <span className="block truncate text-[13px]">{hit.text}</span></button></li>)}</ul>
              {search.state === "ready" && search.value.truncated && <p className={cn(meta, "m-2")}>{t("memory.searchTruncated")}</p>}
            </Status>
              : <Status resource={tree}><ul className="m-0 list-none p-0">{visible.map((entry) => {
                const depth = entry.path.split("/").length - 1;
                const name = entry.path.split("/").at(-1)!;
                const isOpen = !collapsed.has(entry.path);
                return <li key={entry.path}><button type="button" style={{ paddingLeft: 10 + depth * 14 }}
                  aria-expanded={entry.kind === "directory" ? isOpen : undefined} aria-current={selected === entry.path ? "true" : undefined}
                  onClick={() => entry.kind === "file" ? setSelected(entry.path) : setCollapsed((old) => { const next = new Set(old); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path); return next; })}
                  className={cn("flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-[13px] hover:bg-foreground/[0.06]", selected === entry.path && "bg-foreground/[0.08] font-medium")}>
                  {entry.kind === "directory" ? <><ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} /><Folder className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} /></>
                    : <FileText className="ml-5 size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
                  <span className="min-w-0 truncate" title={name}>{name}</span></button></li>;
              })}</ul>
              {tree.state === "ready" && tree.value.truncated && <p className={cn(meta, "m-2")}>{t("memory.treeTruncated")}</p>}</Status>}
          </div>
        </ScrollArea>
      </div>
    </div>
    <div className="min-w-0">
      {!selected ? <Empty icon={<FileText strokeWidth={1.75} />}>{t("memory.choose")}</Empty> : <Status resource={shownFile ? { state: "ready", value: shownFile } : file}>
        {shownFile && <article className={cn(card, "px-7 py-6 transition-opacity duration-150 max-phone:px-5", file.state === "loading" && "opacity-60")}
          aria-label={shownFile.path} aria-busy={file.state === "loading" || undefined}>
          <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b pb-3">
            <h2 className="m-0 font-mono text-[13px] font-medium [overflow-wrap:anywhere]">{shownFile.path}</h2>
            <span className={cn(meta, "ml-auto")}>{t("memory.updated", { when: formatWhen(shownFile.modifiedAt) })}</span></div>
          {shownFile.hiddenLines > 0 && <p className={cn(meta, "mt-0 mb-3 flex items-center gap-1.5")}><Lock className="size-3" />{t("memory.hiddenLines", { count: shownFile.hiddenLines })}</p>}
          <div className="markdown"><Text>{shownFile.content}</Text></div>
        </article>}
      </Status>}
    </div>
  </div>;
}

function Context({ session, reload }: { session?: WebSession; reload: number }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource] = useResource<WebContext>(session ? `/sessions/${session.id}/context` : null, reload);
  if (!session) return <Empty icon={<MessageSquare strokeWidth={1.75} />}>{t("chooseConversation")}</Empty>;
  return <Status resource={resource}>{resource.state === "ready" && <ContextView value={resource.value} title={session.title} />}</Status>;
}

const MCP_TONE: Record<string, string> = { connected: "bg-primary", failed: "bg-destructive", "needs-auth": "bg-destructive/70", pending: "bg-muted-foreground", disabled: "bg-border" };
const MCP_LABEL: Record<string, "mcp.status.connected" | "mcp.status.failed" | "mcp.status.needsAuth" | "mcp.status.pending" | "mcp.status.disabled"> = {
  connected: "mcp.status.connected", failed: "mcp.status.failed", "needs-auth": "mcp.status.needsAuth", pending: "mcp.status.pending", disabled: "mcp.status.disabled" };
const MCP_OAUTH = { ready: null, "login-required": "mcp.oauth.loginRequired", "auth-pending": "mcp.oauth.authPending", "auth-failed": "mcp.oauth.authFailed" } as const satisfies Record<WebMcpOAuthState, string | null>;
const MCP_RECONNECT = {
  reconnected: "study:mcp.reconnect.reconnected", failed: "study:mcp.reconnect.failed", "no-live-session": "study:mcp.reconnect.noLiveSession",
} as const satisfies Record<WebMcpReconnectResult["outcome"], string>;

/** One server's Reconnect button, on the owner conversation's live session. */
function McpReconnect({ server, mutator, onDone }: { server: string; mutator: Mutator; onDone: () => void }) {
  const { t } = useTranslation(["study", "common"]);
  const [busy, setBusy] = useState(false);
  /** How the reconnect went, worded at render. */
  const [note, setNote] = useState<Message | null>(null);
  const run = async () => {
    if (!mutator.bootstrap) return;
    setBusy(true); setNote(null);
    try {
      const value = await mutate<WebMcpReconnectResult>("/mcp/reconnect", "POST", { server }, mutator.bootstrap, mutator.refresh);
      setNote(deferred.t(MCP_RECONNECT[value.outcome])); onDone();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "";
      setNote(deferred.t(code === "session_busy" ? "study:mcp.reconnect.busy"
        : code === "epoch_changed" ? "study:mcp.reconnect.restarted" : "study:mcp.reconnect.unavailable"));
    } finally { setBusy(false); }
  };
  return <span className="inline-flex items-center gap-2">
    <Button variant="outline" size="sm" className="h-7 rounded-lg px-2.5 text-[12px]" disabled={busy || !mutator.bootstrap || !mutator.live} onClick={() => void run()}>
      <RefreshCw className={cn("size-3", busy && "animate-spin")} />{busy ? t("mcp.reconnect.running") : t("mcp.reconnect.action")}</Button>
    {note && <span className={meta} role="status">{say(note)}</span>}</span>;
}

function Mcp({ reload, mutator, ownerId }: { reload: number; mutator: Mutator; ownerId?: string | null }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource, refetch] = useResource<WebMcpView>("/mcp", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  // Configured servers, then those only a live session reports (tomo-internal, plugins).
  const rows = useMemo(() => {
    if (!value) return [];
    const known = new Set(value.servers.map((server) => server.name));
    const extra = [...new Set(value.live.sessions.flatMap((s) => (s.connections ?? []).map((c) => c.name)))].filter((name) => !known.has(name)).sort();
    return [...value.servers.map((server) => ({ name: server.name, server })), ...extra.map((name) => ({ name, server: undefined }))];
  }, [value]);
  const ownerLive = !!value?.live.sessions.some((s) => s.sessionId === ownerId);
  return <Status resource={resource} empty={value && !rows.length ? <Empty icon={<Plug strokeWidth={1.75} />}>{value.live.available && !value.live.sessions.length
    ? t("mcp.emptyNoSession")
    : t("mcp.empty")}</Empty> : undefined}>
    {value && <>
      {!value.live.available ? <p className={cn(meta, "mt-0 mb-3")}>{t("mcp.liveUnavailable")}</p>
        : !value.live.sessions.length && <p className={cn(meta, "mt-0 mb-3")}>{t("mcp.noLiveSession")}</p>}
      <ul className="m-0 list-none space-y-3 p-0">{rows.map(({ name, server }) => {
        const live = value.live.sessions.flatMap((s) => s.connections === null ? [{ sessionId: s.sessionId, status: "unknown" }]
          : s.connections.filter((c) => c.name === name).map((c) => ({ sessionId: s.sessionId, status: c.status as string })));
        const oauth = value.live.oauth.find((entry) => entry.name === name)?.oauth;
        const oauthKey = oauth ? MCP_OAUTH[oauth] : null;
        const enabled = server?.enabled ?? true;
        const ownerReports = live.some((item) => item.sessionId === ownerId && item.status !== "unknown" && item.status !== "disabled");
        return <li key={name} className={cn(card, "px-5 py-4", !enabled && "opacity-75")}>
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 font-mono text-[14px] font-medium">{name}</h2>
            {server ? <>
              <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{server.type}</Badge>
              {!server.enabled && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("mcp.disabled")}</Badge>}
              {server.oauth && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">OAuth</Badge>}
              {server.alwaysLoad && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("mcp.alwaysLoaded")}</Badge>}
            </> : <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("mcp.sessionProvided")}</Badge>}
            {ownerLive && ownerReports && <span className="ml-auto"><McpReconnect server={name} mutator={mutator} onDone={refetch} /></span>}</div>
          {server && <p className={cn(meta, "mt-1.5 mb-0 flex flex-wrap items-center gap-x-1.5")}>
            {server.configured.length ? <><Lock className="size-3" />{t("mcp.configured", { names: server.configured.join(" · ") })}</> : t("mcp.noSettings")}
            {server.timeout !== null && <>{t("mcp.timeout", { seconds: server.timeout })}</>}</p>}
          <div className="mt-3 text-[13px]">{!enabled ? <span className="text-muted-foreground">{t("mcp.notLoadedDisabled")}</span>
            : !live.length ? <span className="text-muted-foreground">{!value.live.available ? t("mcp.statusUnknown") : value.live.sessions.length ? t("mcp.notLoaded") : t("mcp.noSession")}</span>
            : <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">{live.map((item) => <li key={item.sessionId} className="flex items-center gap-1.5">
              <i className={cn("size-1.5 rounded-full", MCP_TONE[item.status] ?? "bg-border")} /><span>{MCP_LABEL[item.status] ? t(MCP_LABEL[item.status]) : t("mcp.status.noAnswer")}</span>
              <span className={meta}>{item.sessionId === ownerId ? (live.length > 1 ? t("mcp.yourConversation") : "") : item.sessionId.slice(0, 6)}</span></li>)}</ul>}
            {oauthKey && <p className={cn(meta, "mt-1.5 mb-0")}><Trans t={t} ns="study" i18nKey="mcp.oauth.hint" values={{ state: t(oauthKey), name }} components={{ cmd: <span className="font-mono" /> }} /></p>}</div>
        </li>;
      })}</ul></>}
  </Status>;
}

function formatValue(field: WebConfigField): ReactNode {
  const t = i18n.getFixedT(null, "study");
  if (field.secret) return <span className="flex items-center gap-1.5 text-muted-foreground"><Lock className="size-3" />
    {!field.set ? t("config.notSet") : field.length !== undefined ? <><span aria-hidden="true" className="font-mono tracking-widest">•••</span><span className="sr-only">{t("config.hidden")}</span><span className="font-mono text-[11px]">{t("config.chars", { count: field.length })}</span></> : t("config.set")}</span>;
  const value = field.value;
  if (value === undefined || value === null || value === "") return <span className="text-muted-foreground">—</span>;
  if (Array.isArray(value)) return value.length ? <span className="font-mono text-xs [overflow-wrap:anywhere]">{value.map(String).join(", ")}</span> : <span className="text-muted-foreground">{t("config.empty")}</span>;
  if (typeof value === "boolean") return <Badge variant={value ? "secondary" : "outline"} className="rounded-md font-mono text-[11px] font-normal">{String(value)}</Badge>;
  if (typeof value === "object") return <span className="text-muted-foreground">{t("config.empty")}</span>;
  return <span className="font-mono text-xs [overflow-wrap:anywhere]">{String(value)}</span>;
}

function Config({ reload }: { reload: number }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource] = useResource<WebConfigView>("/config", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const groups = useMemo(() => {
    const map = new Map<string, WebConfigField[]>();
    for (const field of value?.fields ?? []) {
      const group = field.path.length > 1 ? field.path[0] : "general";
      let bucket = map.get(group);
      if (!bucket) { bucket = []; map.set(group, bucket); }
      bucket.push(field);
    }
    return [...map].sort(([a], [b]) => a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b));
  }, [value]);
  return <>
    <LanguageSetting />
    <Status resource={resource} empty={value?.missing ? <Empty icon={<SlidersHorizontal strokeWidth={1.75} />}>{t("config.missing")}</Empty> : undefined}>
    {value && <>
      <p className={cn(meta, "mt-0 mb-4")}>{t("config.note", { when: formatWhen(value.modifiedAt) })}</p>
      <div className="space-y-3">{groups.map(([group, fields], index) => <Collapsible key={group} defaultOpen={index < 3} className={cn(card, "overflow-hidden")}>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 px-5 py-3.5 text-left transition-colors hover:bg-foreground/[0.04]">
          <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          <span className="text-[14px] font-medium">{group === "general" ? t("config.general") : group}</span><span className={cn(meta, "ml-auto")}>{fields.length}</span></CollapsibleTrigger>
        <CollapsibleContent><dl className="m-0 divide-y border-t px-5">{fields.map((field) =>
          <div key={field.path.join(".")} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4 py-2.5 text-[13px] max-phone:grid-cols-1 max-phone:gap-1">
            <dt className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{(group === "general" ? field.path : field.path.slice(1)).join(".")}</dt>
            <dd className="m-0 min-w-0">{formatValue(field)}</dd></div>)}</dl></CollapsibleContent>
      </Collapsible>)}</div>
      {value.truncated && <p className={cn(meta, "mt-3")}>{t("config.truncated")}</p>}
    </>}
  </Status></>;
}
