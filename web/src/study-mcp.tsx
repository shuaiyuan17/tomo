import { useEffect, useMemo, useState } from "react";
import { AlertCircle, ChevronRight, ExternalLink, LogIn, Lock, Plug, RefreshCw, RotateCw, TriangleAlert, Wrench } from "lucide-react";
import { ApiError, mutate } from "./api.js";
import type { WebMcpLoginCompleteResult, WebMcpLoginResult, WebMcpOAuthState, WebMcpReconnectResult, WebMcpServer, WebMcpTool, WebMcpView, WebRestartResult } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useResource } from "./study-data.js";
import { listMotion, measureExit, useAppeared, useExiting } from "./motion.js";
import { McpAdd, McpEntryControls } from "./study-mcp-edit.js";
import { useTranslation } from "./i18n/index.js";
import { deferred, say, type Message, type MessageKey } from "./i18n/message.js";
import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:mcp.status.*
// i18n-dynamic: study:mcp.oauth.*
// i18n-dynamic: study:mcp.reconnect.*
// i18n-dynamic: study:mcp.restart.*
// i18n-dynamic: study:mcp.login.*

const MCP_TONE: Record<string, string> = { connected: "bg-primary", failed: "bg-destructive", "needs-auth": "bg-destructive/70", pending: "bg-muted-foreground", disabled: "bg-border" };
const MCP_LABEL: Record<string, "mcp.status.connected" | "mcp.status.failed" | "mcp.status.needsAuth" | "mcp.status.pending" | "mcp.status.disabled"> = {
  connected: "mcp.status.connected", failed: "mcp.status.failed", "needs-auth": "mcp.status.needsAuth", pending: "mcp.status.pending", disabled: "mcp.status.disabled" };
const MCP_OAUTH = { ready: null, "login-required": "mcp.oauth.loginRequired", "auth-pending": "mcp.oauth.authPending", "auth-failed": "mcp.oauth.authFailed" } as const satisfies Record<WebMcpOAuthState, string | null>;
const MCP_RECONNECT = {
  reconnected: "study:mcp.reconnect.reconnected", failed: "study:mcp.reconnect.failed", "no-live-session": "study:mcp.reconnect.noLiveSession",
} as const satisfies Record<WebMcpReconnectResult["outcome"], string>;
const MCP_RESTART_ERROR: Record<string, string> = {
  session_busy: "study:mcp.restart.busy", epoch_changed: "study:mcp.restart.alreadyRestarted",
};
const badge = "rounded-md text-[11px] font-normal tracking-[0.02em]";

/** `plugin:<plugin>:<server>` → its parts; null for any other name. */
export function pluginServer(name: string): { plugin: string; server: string } | null {
  const match = /^plugin:([^:]+):(.+)$/.exec(name);
  return match ? { plugin: match[1]!, server: match[2]! } : null;
}

/** The SDK's "Executable not found in $PATH" names the transport, not the command; say what it means. */
function isCommandNotFound(error: string): boolean {
  return /^Executable not found in \$PATH/i.test(error) || /\bENOENT\b.*\bspawn\b|\bspawn\b.*\bENOENT\b/.test(error);
}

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

/**
 * The note on top when config.json differs from what the running daemon
 * loaded, with a Restart button (confirmed first: it restarts all of Tomo).
 */
export function McpRestartNotice({ mutator, started, onRestarted, notice }: { mutator: Mutator; started: boolean; onRestarted: () => void; /** What waits for it, when it is not the MCP servers. */ notice?: string }) {
  const { t } = useTranslation(["study", "common"]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restart = async () => {
    if (!mutator.bootstrap) return;
    setBusy(true); setError(null);
    try {
      await mutate<WebRestartResult>("/restart", "POST", { confirm: true }, mutator.bootstrap, mutator.refresh);
      setOpen(false); onRestarted();
    } catch (err) {
      setError(err instanceof ApiError ? err.code : "unavailable");
    } finally { setBusy(false); }
  };
  return <Alert className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl">
    <RotateCw aria-hidden="true" />
    <AlertDescription className="min-w-0 flex-1 text-[13px]">{started ? t("mcp.restart.started") : notice ?? t("mcp.restart.notice")}</AlertDescription>
    {!started && <Button size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={!mutator.bootstrap || !mutator.live} onClick={() => { setError(null); setOpen(true); }}>
      {t("mcp.restart.action")}</Button>}
    <AlertDialog open={open} busy={busy} onOpenChange={(next) => { if (!next && !busy) { setOpen(false); setError(null); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("mcp.restart.confirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>{t("mcp.restart.confirmBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        {error !== null && <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>
          {t((MCP_RESTART_ERROR[error] ?? "study:mcp.restart.unavailable") as "study:mcp.restart.unavailable")}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:action.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={() => void restart()}>{busy ? t("mcp.restart.running") : t("mcp.restart.action")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </Alert>;
}

const MCP_LOGIN_ERROR: Record<string, MessageKey> = {
  no_oauth: "study:mcp.login.noOauth", unknown_server: "study:mcp.login.unknownServer", no_headers: "study:mcp.login.noHeaders",
  not_interactive: "study:mcp.login.notInteractive", session_busy: "study:mcp.login.failed", epoch_changed: "study:mcp.reconnect.restarted",
};
const MCP_PASTE_RESULT: Record<WebMcpLoginCompleteResult["status"], MessageKey> = {
  completed: "study:mcp.login.pasteCompleted", "already-completed": "study:mcp.login.pasteUsed", "not-matched": "study:mcp.login.pasteNotMatched",
  "unknown-state": "study:mcp.login.pasteUnknown", ambiguous: "study:mcp.login.pasteAmbiguous", failed: "study:mcp.login.pasteFailed",
};

/**
 * Sign in to one OAuth server: the authorize page opens in a new tab (opened
 * on the click itself, so no popup blocker stops it; a plain link if it
 * does). Signing in lands on Tomo's own listener on this Mac; a browser on
 * another device pastes the address it ended on. `onStarted` lets the card
 * look again until the server is signed in.
 */
export function McpSignIn({ server, mutator, onStarted }: { server: string; mutator: Mutator; onStarted: () => void }) {
  const { t } = useTranslation(["study", "common"]);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState<Message | null>(null);
  const [redirect, setRedirect] = useState("");
  const start = async () => {
    if (!mutator.bootstrap) return;
    // Opened now, while the click still counts as the person's; pointed at the page once it is known.
    const tab = window.open("", "_blank");
    setBusy(true); setNote(null);
    try {
      const value = await mutate<WebMcpLoginResult>("/mcp/login", "POST", { server }, mutator.bootstrap, mutator.refresh);
      if ("error" in value) {
        tab?.close();
        setNote(deferred.t(MCP_LOGIN_ERROR[value.error] ?? "study:mcp.login.failed"));
        return;
      }
      setUrl(value.url);
      if (tab) { tab.opener = null; tab.location.href = value.url; }
      onStarted();
    } catch (err) {
      tab?.close();
      setNote(deferred.t(MCP_LOGIN_ERROR[err instanceof ApiError ? err.code : ""] ?? "study:mcp.login.failed"));
    } finally { setBusy(false); }
  };
  const paste = async () => {
    if (!mutator.bootstrap || !redirect.trim()) return;
    setBusy(true); setNote(null);
    try {
      const value = await mutate<WebMcpLoginCompleteResult>("/mcp/login/complete", "POST", { redirect: redirect.trim() }, mutator.bootstrap, mutator.refresh);
      setNote(deferred.t(MCP_PASTE_RESULT[value.status]));
      if (value.status === "completed" || value.status === "already-completed") { setRedirect(""); onStarted(); }
    } catch {
      setNote(deferred.t("study:mcp.login.failed"));
    } finally { setBusy(false); }
  };
  return <div className="mt-2 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" className="h-7 rounded-lg px-2.5 text-[12px]" disabled={busy || !mutator.bootstrap || !mutator.live} onClick={() => void start()}>
        <LogIn className="size-3" />{busy && !url ? t("mcp.login.starting") : url ? t("mcp.login.again") : t("mcp.login.action")}</Button>
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className={cn(meta, "inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground")}>
        {t("mcp.login.open")}<ExternalLink className="size-3" /></a>}
      {note && <span className={meta} role="status">{say(note)}</span>}
    </div>
    {url && <>
      <p className={cn(meta, "m-0")}>{t("mcp.login.waiting")}</p>
      <form className="flex max-w-xl gap-2" onSubmit={(event) => { event.preventDefault(); void paste(); }}>
        <Input value={redirect} onChange={(event) => setRedirect(event.target.value)} className="h-8 text-[12px]" spellCheck={false} autoComplete="off"
          placeholder={t("mcp.login.pastePlaceholder")} aria-label={t("mcp.login.pasteLabel")} />
        <Button type="submit" variant="outline" size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={busy || !redirect.trim()}>{t("mcp.login.pasteAction")}</Button>
      </form>
    </>}
  </div>;
}

/** A server's tools: a count that opens the list. */
function McpTools({ tools }: { tools: WebMcpTool[] }) {
  const { t } = useTranslation(["study", "common"]);
  const [open, setOpen] = useState(false);
  return <Collapsible open={open} onOpenChange={setOpen} className="mt-2">
    <CollapsibleTrigger className={cn(meta, "group inline-flex items-center gap-1 rounded-md hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring")}>
      <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" /><Wrench className="size-3" />{t("mcp.tools.count", { count: tools.length })}
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="m-0 mt-2 list-none space-y-1.5 border-l pl-3 p-0">{tools.map((tool) => <li key={tool.name} className="text-[12px] leading-snug">
        <span className="font-mono">{tool.name}</span>
        {tool.readOnly && <Badge variant="outline" className={cn(badge, "ml-1.5 h-4 px-1 text-[10.5px]")}>{t("mcp.tools.readOnly")}</Badge>}
        {tool.destructive && <Badge variant="outline" className={cn(badge, "ml-1.5 h-4 border-destructive/40 px-1 text-[10.5px] text-destructive")}>{t("mcp.tools.destructive")}</Badge>}
        {tool.description && <span className="block text-muted-foreground [overflow-wrap:anywhere]">{tool.description}</span>}
      </li>)}</ul>
    </CollapsibleContent>
  </Collapsible>;
}

interface Row { name: string; server?: WebMcpServer; removed?: boolean }
const rowName = (row: Row) => row.name;

export function Mcp({ reload, mutator, ownerId }: { reload: number; mutator: Mutator; ownerId?: string | null }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource, refetch] = useResource<WebMcpView>("/mcp", reload, { keepLast: true });
  const value = resource.state === "ready" ? resource.value : undefined;
  // After a restart from here: look again while Tomo comes back.
  const [restartedAt, setRestartedAt] = useState<number | null>(null);
  useEffect(() => {
    if (restartedAt === null) return;
    const timers = [4_000, 9_000, 16_000, 30_000].map((ms) => setTimeout(refetch, ms));
    timers.push(setTimeout(() => setRestartedAt(null), 31_000));
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, [restartedAt, refetch]);
  // While a sign-in runs in another tab: look again every few seconds, for up to five minutes.
  const [watchingSince, setWatchingSince] = useState<number | null>(null);
  useEffect(() => {
    if (watchingSince === null) return;
    const timer = setInterval(() => {
      if (Date.now() - watchingSince > 300_000) { setWatchingSince(null); return; }
      refetch();
    }, 3_000);
    return () => clearInterval(timer);
  }, [watchingSince, refetch]);
  // Configured servers, then those removed from the file but still loaded, then those only a live session reports (tomo-internal, plugins).
  const rows = useMemo((): Row[] => {
    if (!value) return [];
    const known = new Set(value.servers.map((server) => server.name));
    const removed = (value.removed ?? []).filter((name) => !known.has(name));
    for (const name of removed) known.add(name);
    const extra = [...new Set(value.live.sessions.flatMap((s) => (s.connections ?? []).map((c) => c.name)))].filter((name) => !known.has(name)).sort();
    return [...value.servers.map((server) => ({ name: server.name, server })), ...removed.map((name) => ({ name, removed: true })), ...extra.map((name) => ({ name }))];
  }, [value]);
  // A server added rises in; one gone (removed and restarted) fades and the list closes up.
  const appeared = useAppeared(rows.map(rowName), "mcp");
  const shown = useExiting(rows, rowName);
  const ownerLive = !!value?.live.sessions.some((s) => s.sessionId === ownerId);
  const restartNeeded = !!value && (value.restartNeeded ?? (value.servers.some((server) => server.pending) || (value.removed?.length ?? 0) > 0));
  const tools = useMemo(() => new Map((value?.live.tools ?? []).map((entry) => [entry.server, entry.tools])), [value]);
  return <>{value && <McpAdd mutator={mutator} onAdded={refetch} />}<Status resource={resource} empty={value && !shown.length ? <Empty icon={<Plug strokeWidth={1.75} />}>{value.live.available && !value.live.sessions.length
    ? t("mcp.emptyNoSession")
    : t("mcp.empty")}</Empty> : undefined}>
    {value && <>
      {(restartNeeded || restartedAt !== null) && <McpRestartNotice mutator={mutator} started={restartedAt !== null} onRestarted={() => setRestartedAt(Date.now())} />}
      {!value.live.available ? <p className={cn(meta, "mt-0 mb-3")}>{t("mcp.liveUnavailable")}</p>
        : !value.live.sessions.length && <p className={cn(meta, "mt-0 mb-3")}>{t("mcp.noLiveSession")}</p>}
      <ul className="m-0 list-none space-y-3 p-0">{shown.map(({ item: { name, server, removed }, exiting }) => {
        const live = value.live.sessions.flatMap((s) => s.connections === null ? [{ sessionId: s.sessionId, status: "unknown", error: undefined as string | undefined }]
          : s.connections.filter((c) => c.name === name).map((c) => ({ sessionId: s.sessionId, status: c.status as string, error: c.error })));
        const oauth = value.live.oauth.find((entry) => entry.name === name)?.oauth;
        const oauthKey = oauth ? MCP_OAUTH[oauth] : null;
        const enabled = server?.enabled ?? true;
        const ownerReports = live.some((item) => item.sessionId === ownerId && item.status !== "unknown" && item.status !== "disabled");
        // The owner conversation's reason first, else any session's.
        const error = (live.find((item) => item.sessionId === ownerId && item.error) ?? live.find((item) => item.error))?.error;
        const plugin = pluginServer(name);
        const serverTools = tools.get(name);
        return <li key={name} ref={exiting ? measureExit : undefined} inert={exiting || undefined}
          className={cn(card, "px-5 py-4", (!enabled || removed) && "opacity-75", listMotion(exiting, appeared.has(name)))}>
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 font-mono text-[14px] font-medium [overflow-wrap:anywhere]">{plugin ? plugin.server : name}</h2>
            {server ? <>
              <Badge variant="outline" className={badge}>{server.type}</Badge>
              {!server.enabled && <Badge variant="outline" className={badge}>{t("mcp.disabled")}</Badge>}
              {server.oauth && <Badge variant="outline" className={badge}>OAuth</Badge>}
              {server.alwaysLoad && <Badge variant="outline" className={badge}>{t("mcp.alwaysLoaded")}</Badge>}
              {server.pending && <Badge variant="secondary" className={badge}>{server.pending === "added" ? t("mcp.pending.added") : t("mcp.pending.changed")}</Badge>}
            </> : removed ? <Badge variant="secondary" className={badge}>{t("mcp.pending.removed")}</Badge>
              : plugin ? <Badge variant="outline" className={badge}>{t("mcp.fromPlugin", { plugin: plugin.plugin })}</Badge>
                : <Badge variant="outline" className={badge}>{t("mcp.sessionProvided")}</Badge>}
            <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-2">
              {ownerLive && ownerReports && <McpReconnect server={name} mutator={mutator} onDone={refetch} />}
              {server && <McpEntryControls server={server} mutator={mutator} onDone={refetch} />}</span></div>
          {server && <p className={cn(meta, "mt-1.5 mb-0 flex flex-wrap items-center gap-x-1.5")}>
            {server.target && <span className="font-mono normal-case [overflow-wrap:anywhere]">{server.target}</span>}
            {server.target && <span aria-hidden="true">·</span>}
            {server.configured.length ? <><Lock className="size-3" />{t("mcp.configured", { names: server.configured.join(" · ") })}</> : t("mcp.noSettings")}
            {server.timeout !== null && <>{t("mcp.timeout", { seconds: server.timeout })}</>}</p>}
          {server?.problem && <p className="mt-2 mb-0 flex items-start gap-1.5 text-[13px] text-destructive"><AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="[overflow-wrap:anywhere]">{t("mcp.problem", { problem: server.problem })}</span></p>}
          {server?.missingEnv?.length ? <p className="mt-2 mb-0 flex items-start gap-1.5 text-[13px] text-warn"><TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            <span className="[overflow-wrap:anywhere]">{t("mcp.missingEnv", { names: server.missingEnv.join(", ") })}</span></p> : null}
          <div className="mt-3 text-[13px]">{server?.problem ? <span className="text-muted-foreground">{t("mcp.notLoadedProblem")}</span>
            : removed ? <span className="text-muted-foreground">{t("mcp.removedNote")}</span>
            : !enabled ? <span className="text-muted-foreground">{t("mcp.notLoadedDisabled")}</span>
            : server?.pending === "added" ? <span className="text-muted-foreground">{t("mcp.pendingNote")}</span>
            : !live.length ? <span className="text-muted-foreground">{!value.live.available ? t("mcp.statusUnknown") : value.live.sessions.length ? t("mcp.notLoaded") : t("mcp.noSession")}</span>
            : <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">{live.map((item) => <li key={item.sessionId} className="flex items-center gap-1.5">
              <i className={cn("size-1.5 rounded-full", MCP_TONE[item.status] ?? "bg-border")} /><span>{MCP_LABEL[item.status] ? t(MCP_LABEL[item.status]) : t("mcp.status.noAnswer")}</span>
              <span className={meta}>{item.sessionId === ownerId ? (live.length > 1 ? t("mcp.yourConversation") : "") : item.sessionId.slice(0, 6)}</span></li>)}</ul>}
            {error && !server?.problem && <p className="mt-1.5 mb-0 text-[12px] text-destructive [overflow-wrap:anywhere]">
              {isCommandNotFound(error) ? server?.target ? t("mcp.error.commandNotFound", { command: server.target }) : t("mcp.error.commandNotFoundBare") : t("mcp.error.reason", { error })}</p>}
            {oauthKey && <p className={cn(meta, "mt-1.5 mb-0")}>{t(oauthKey)}</p>}
            {(oauthKey || (server?.oauth && live.some((item) => item.status === "needs-auth"))) && server && !server.pending && <McpSignIn server={name} mutator={mutator} onStarted={() => setWatchingSince(Date.now())} />}
            {!server?.oauth && live.some((item) => item.status === "needs-auth") && server && <p className={cn(meta, "mt-1.5 mb-0")}>{t("mcp.login.needsOauthBlock")}</p>}
            {serverTools?.length ? <McpTools tools={serverTools} /> : null}</div>
        </li>;
      })}</ul></>}
  </Status></>;
}
