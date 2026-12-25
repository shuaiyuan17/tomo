import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertCircle, ExternalLink, LogIn, Lock, Plug, PlugZap, RotateCw, TriangleAlert, Wrench } from "lucide-react";
import { ApiError, mutate } from "./api.js";
import type { WebMcpLoginCompleteResult, WebMcpLoginResult, WebMcpOAuthState, WebMcpReconnectResult, WebMcpServer, WebMcpTool, WebMcpView, WebRestartResult } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useResource, useRestartPolling } from "./study-data.js";
import { listMotion, measureExit, useAppeared, useExiting } from "./motion.js";
import { McpAdd, McpEntryControls } from "./study-mcp-edit.js";
import { StatusMark, type MarkStatus } from "./status-mark.js";
import { useTranslation } from "./i18n/index.js";
import { deferred, say, type Message, type MessageKey } from "./i18n/message.js";
import { Empty, gutter, iconButton, meta, panel, row, SectionHeading, Status, type Mutator } from "./study-ui.js";

// i18n-dynamic: study:mcp.status.*
// i18n-dynamic: study:mcp.oauth.*
// i18n-dynamic: study:mcp.reconnect.*
// i18n-dynamic: study:mcp.restart.*
// i18n-dynamic: study:mcp.login.*

/**
 * A connection state as a row's mark and the colour of its word. Each has a shape of its own (status-mark.tsx):
 * connected a dot, failed a cross, needing sign-in the "!" badge, disabled a dash, and anything not known yet
 * (connecting, no answer) a ring. Listed worst first: a row's mark is the worst state any session reports.
 */
const MCP_STATE: Array<[status: string, mark: MarkStatus, word: string]> = [
  ["failed", "failed", "text-destructive"], ["needs-auth", "needsYou", "text-warn"], ["pending", "queued", "text-muted-foreground"],
  ["connected", "active", "text-foreground/85"], ["disabled", "stopped", "text-muted-foreground"],
];
const stateOf = (status: string) => MCP_STATE.find(([name]) => name === status);
const MCP_LABEL: Record<string, "mcp.status.connected" | "mcp.status.failed" | "mcp.status.needsAuth" | "mcp.status.pending" | "mcp.status.disabled"> = {
  connected: "mcp.status.connected", failed: "mcp.status.failed", "needs-auth": "mcp.status.needsAuth", pending: "mcp.status.pending", disabled: "mcp.status.disabled" };
const MCP_OAUTH = { ready: null, "login-required": "mcp.oauth.loginRequired", "auth-pending": "mcp.oauth.authPending", "auth-failed": "mcp.oauth.authFailed" } as const satisfies Record<WebMcpOAuthState, string | null>;
const MCP_RECONNECT = {
  reconnected: "study:mcp.reconnect.reconnected", failed: "study:mcp.reconnect.failed", "no-live-session": "study:mcp.reconnect.noLiveSession",
} as const satisfies Record<WebMcpReconnectResult["outcome"], string>;
const MCP_RESTART_ERROR: Record<string, string> = {
  session_busy: "study:mcp.restart.busy", epoch_changed: "study:mcp.restart.alreadyRestarted",
};
/** A chip: a server's transport and what is not the default about it (`warn`: it waits for a restart), a tool's marks. */
function Chip({ tone, children }: { tone?: "warn" | "destructive"; children: ReactNode }) {
  return <span data-chip="" className={cn("shrink-0 rounded-md px-1.5 text-[11.5px] leading-5 whitespace-nowrap",
    tone === "warn" ? "bg-warn/[0.13] text-warn" : tone === "destructive" ? "bg-destructive/[0.1] text-destructive" : "bg-foreground/[0.07] text-muted-foreground")}>{children}</span>;
}
/** A small button that is not the row's main thing to do: one step of fill, no edge. */
const quietButton = "h-8 rounded-lg bg-foreground/[0.07] px-3 text-[12px] hover:bg-foreground/[0.11] dark:hover:bg-foreground/[0.11] pointer-coarse:h-9";

function pluginServer(name: string): { plugin: string; server: string } | null {
  const match = /^plugin:([^:]+):(.+)$/.exec(name);
  return match ? { plugin: match[1]!, server: match[2]! } : null;
}

/** The SDK's "Executable not found in $PATH" names the transport, not the command. */
function isCommandNotFound(error: string): boolean {
  return /^Executable not found in \$PATH/i.test(error) || /\bENOENT\b.*\bspawn\b|\bspawn\b.*\bENOENT\b/.test(error);
}

/** Reconnect on the owner conversation's live session: the button at the row's end, and what came of it for the row to say. */
function useReconnect(server: string, mutator: Mutator, onDone: () => void) {
  const { t } = useTranslation(["study", "common"]);
  const [busy, setBusy] = useState(false);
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
  const label = busy ? t("mcp.reconnect.running") : t("mcp.reconnect.action");
  const button = <Tip label={label}>
    <button type="button" data-press="icon" data-mcp-reconnect="" aria-label={label} disabled={busy || !mutator.bootstrap || !mutator.live} onClick={() => void run()}
      className={cn(iconButton, "disabled:pointer-events-none disabled:opacity-50")}><PlugZap className={cn("size-4", busy && "animate-pulse")} strokeWidth={1.75} aria-hidden="true" /></button>
  </Tip>;
  return { button, note };
}

/** When config.json differs from what the daemon loaded: one strip of fill with what waits and the way to apply it. Restart is confirmed first (it restarts all of Tomo). */
export function McpRestartNotice({ mutator, started, onRestarted, notice, className = "mb-4" }: { mutator: Mutator; started: boolean; onRestarted: () => void; /** What waits for it, when it is not the MCP servers. */ notice?: string; className?: string }) {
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
  return <div role="alert" data-restart-notice="" className={cn(panel, "flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 pr-2.5 pl-3", className)}>
    <RotateCw className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    <p className="m-0 min-w-0 flex-1 basis-60 text-[13px] leading-5">{started ? t("mcp.restart.started") : notice ?? t("mcp.restart.notice")}</p>
    {!started && <Button size="sm" className="ml-auto h-8 rounded-lg px-3 text-[12px] pointer-coarse:h-9" disabled={!mutator.bootstrap || !mutator.live} onClick={() => { setError(null); setOpen(true); }}>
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
  </div>;
}

const MCP_LOGIN_ERROR: Record<string, MessageKey> = {
  no_oauth: "study:mcp.login.noOauth", unknown_server: "study:mcp.login.unknownServer", no_headers: "study:mcp.login.noHeaders",
  not_interactive: "study:mcp.login.notInteractive", session_busy: "study:mcp.login.failed", epoch_changed: "study:mcp.reconnect.restarted",
};
const MCP_PASTE_RESULT: Record<WebMcpLoginCompleteResult["status"], MessageKey> = {
  completed: "study:mcp.login.pasteCompleted", "already-completed": "study:mcp.login.pasteUsed", "not-matched": "study:mcp.login.pasteNotMatched",
  "unknown-state": "study:mcp.login.pasteUnknown", ambiguous: "study:mcp.login.pasteAmbiguous", failed: "study:mcp.login.pasteFailed",
};

/** Sign-in lands on Tomo's listener on this Mac; a browser on another device pastes the address it ended on. */
function McpSignIn({ server, mutator, onStarted }: { server: string; mutator: Mutator; onStarted: () => void }) {
  const { t } = useTranslation(["study", "common"]);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [note, setNote] = useState<Message | null>(null);
  const [redirect, setRedirect] = useState("");
  const start = async () => {
    if (!mutator.bootstrap) return;
    // Opened while the click still counts as the person's (no popup blocker); pointed at the page once known.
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
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
      <Button size="sm" className="h-7 rounded-lg px-2.5 text-[12px] pointer-coarse:h-9" disabled={busy || !mutator.bootstrap || !mutator.live} onClick={() => void start()}>
        <LogIn className="size-3" />{busy && !url ? t("mcp.login.starting") : url ? t("mcp.login.again") : t("mcp.login.action")}</Button>
      {url && <a href={url} target="_blank" rel="noopener noreferrer" className={cn(meta, "inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground")}>
        {t("mcp.login.open")}<ExternalLink className="size-3" /></a>}
      {note && <span className={cn(meta, "[overflow-wrap:anywhere]")} role="status">{say(note)}</span>}
    </div>
    {url && <>
      <p className={cn(meta, "m-0 max-w-xl")}>{t("mcp.login.waiting")}</p>
      <form className="flex max-w-xl gap-2" onSubmit={(event) => { event.preventDefault(); void paste(); }}>
        <Input value={redirect} onChange={(event) => setRedirect(event.target.value)} className="h-8 rounded-lg text-[12px] md:text-[12px] pointer-coarse:h-9" spellCheck={false} autoComplete="off"
          placeholder={t("mcp.login.pastePlaceholder")} aria-label={t("mcp.login.pasteLabel")} />
        <Button type="submit" variant="ghost" size="sm" className={quietButton} disabled={busy || !redirect.trim()}>{t("mcp.login.pasteAction")}</Button>
      </form>
    </>}
  </div>;
}

/** What a server offers: the count on its row, and the list (up to 100, each with what it does) to read in a dialog. */
function McpTools({ server, tools }: { server: string; tools: WebMcpTool[] }) {
  const { t } = useTranslation(["study", "common"]);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-press="control" data-mcp-tools={server} aria-haspopup="dialog" onClick={() => setOpen(true)}
      className="relative -mx-1.5 inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[12px] text-muted-foreground outline-none transition-[background-color,color,scale] hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5">
      <Wrench className="size-3" strokeWidth={1.75} aria-hidden="true" />{t("mcp.tools.count", { count: tools.length })}</button>
    <Dialog open={open} onOpenChange={setOpen} closeLabel={t("common:action.close")} title={<span className="font-mono text-[15px]">{server}</span>}>
      <div data-mcp-tools-dialog={server}>
        <p className={cn(meta, "m-0 mb-1.5")}>{t("mcp.tools.count", { count: tools.length })}</p>
        {/* One list to read down: a line between its rows. */}
        <ul className="m-0 list-none divide-y p-0">{tools.map((tool) => <li key={tool.name} className="py-2.5 last:pb-0">
          <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1"><span className="font-mono text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{tool.name}</span>
            {tool.readOnly && <Chip>{t("mcp.tools.readOnly")}</Chip>}
            {tool.destructive && <Chip tone="destructive">{t("mcp.tools.destructive")}</Chip>}</p>
          {tool.description && <p className="mt-0.5 mb-0 text-[13px] leading-[19px] text-muted-foreground [overflow-wrap:anywhere]">{tool.description}</p>}
        </li>)}</ul>
      </div>
    </Dialog>
  </>;
}

interface Row { name: string; server?: WebMcpServer; removed?: boolean }
const rowName = (row: Row) => row.name;

/**
 * One server: a mark for its state, its name and what is not the default about it, where it runs, what the live
 * sessions say of it (and why it failed, in words), then what can be done: sign in, look at its tools, and at
 * the row's end reconnect, turn it off, remove it.
 */
function McpRow({ item: { name, server, removed }, value, ownerId, tools, mutator, refetch, onSignIn, exiting, motion }: { item: Row; value: WebMcpView; ownerId?: string | null;
  tools?: WebMcpTool[]; mutator: Mutator; refetch: () => void; onSignIn: () => void; exiting: boolean; motion?: string }) {
  const { t } = useTranslation(["study", "common"]);
  const live = value.live.sessions.flatMap((s) => s.connections === null ? [{ sessionId: s.sessionId, status: "unknown", error: undefined as string | undefined }]
    : s.connections.filter((c) => c.name === name).map((c) => ({ sessionId: s.sessionId, status: c.status as string, error: c.error })));
  const oauth = value.live.oauth.find((entry) => entry.name === name)?.oauth;
  const oauthKey = oauth ? MCP_OAUTH[oauth] : null;
  const enabled = server?.enabled ?? true;
  const ownerLive = value.live.sessions.some((s) => s.sessionId === ownerId);
  const ownerReports = live.some((item) => item.sessionId === ownerId && item.status !== "unknown" && item.status !== "disabled");
  // The owner conversation's reason first, else any session's.
  const error = (live.find((item) => item.sessionId === ownerId && item.error) ?? live.find((item) => item.error))?.error;
  const plugin = pluginServer(name);
  const needsAuth = live.some((item) => item.status === "needs-auth");
  const reconnect = useReconnect(name, mutator, refetch);
  /** Why turning it on or off did not go through. */
  const [refusal, setRefusal] = useState<Message | null>(null);
  // Why it is not in any session, in a sentence; null: the sessions' own words.
  const notLive = server?.problem ? t("mcp.notLoadedProblem") : removed ? t("mcp.removedNote") : !enabled ? t("mcp.notLoadedDisabled")
    : server?.pending === "added" ? t("mcp.pendingNote")
    : !live.length ? (!value.live.available ? t("mcp.statusUnknown") : value.live.sessions.length ? t("mcp.notLoaded") : t("mcp.noSession")) : null;
  const worst = MCP_STATE.find(([status]) => live.some((item) => item.status === status))?.[1];
  const mark: MarkStatus = server?.problem ? "failed" : removed || !enabled ? "stopped" : server?.pending === "added" ? "queued"
    : worst === "failed" ? "failed" : worst === "needsYou" || oauth === "login-required" || oauth === "auth-failed" ? "needsYou" : worst ?? "queued";
  const caption = "mb-0 text-[12px] leading-[17px] [overflow-wrap:anywhere]";
  return <li ref={exiting ? measureExit : undefined} inert={exiting || undefined} data-mcp-server={name} className={cn("rounded-[10px]", motion)}>
    <div className={cn(row, "grid grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-x-3 pr-2 transition-colors hover:bg-foreground/[0.04]")}>
      <StatusMark status={mark} />
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className={cn("m-0 min-w-0 font-mono text-[13px] leading-5 font-medium [overflow-wrap:anywhere]", (!enabled || removed) && "text-muted-foreground")}>{plugin ? plugin.server : name}</h3>
        {server ? <>
          <Chip>{server.type}</Chip>
          {!server.enabled && <Chip>{t("mcp.disabled")}</Chip>}
          {server.oauth && <Chip>OAuth</Chip>}
          {server.alwaysLoad && <Chip>{t("mcp.alwaysLoaded")}</Chip>}
          {server.pending && <Chip tone="warn">{server.pending === "added" ? t("mcp.pending.added") : t("mcp.pending.changed")}</Chip>}
        </> : removed ? <Chip tone="warn">{t("mcp.pending.removed")}</Chip>
          : plugin ? <Chip>{t("mcp.fromPlugin", { plugin: plugin.plugin })}</Chip>
            : <Chip>{t("mcp.sessionProvided")}</Chip>}
      </div>
      <div className="col-start-3 row-span-2 row-start-1 -my-1 flex shrink-0 items-center gap-0.5 self-start @max-[640px]/study:row-span-1 pointer-coarse:-my-2">
        {ownerLive && ownerReports && reconnect.button}
        {server && <McpEntryControls server={server} mutator={mutator} onDone={refetch} onRefused={setRefusal} />}
      </div>
      <div className="col-start-2 row-start-2 min-w-0 @max-[640px]/study:col-end-4">
        {server && <p className={cn(meta, "mt-0.5 mb-0 flex flex-wrap items-center gap-x-1.5")}>
          {server.target && <span className="font-mono text-[11.5px] [overflow-wrap:anywhere]">{server.target}</span>}
          {/* The dot goes with what follows it, so a line never ends on one. */}
          <span className="inline-flex min-w-0 items-baseline gap-x-1.5">{server.target && <span aria-hidden="true">·</span>}
            {server.configured.length > 0 && <Lock className="size-3 shrink-0 self-center" aria-hidden="true" />}
            <span className="min-w-0">{server.configured.length ? t("mcp.configured", { names: server.configured.join(" · ") }) : t("mcp.noSettings")}{server.timeout !== null && t("mcp.timeout", { seconds: server.timeout })}</span></span></p>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3.5 gap-y-0.5 text-[13px] leading-5">
          {notLive ? <span className="text-muted-foreground">{notLive}</span>
            : <ul className="m-0 flex list-none flex-wrap gap-x-3.5 gap-y-0.5 p-0">{live.map((item) => {
              const session = item.sessionId === ownerId ? (live.length > 1 ? t("mcp.yourConversation") : "") : item.sessionId.slice(0, 6);
              return <li key={item.sessionId} data-mcp-status={item.status} className="flex items-baseline gap-1.5">
                <span className={stateOf(item.status)?.[2] ?? "text-muted-foreground"}>{t(MCP_LABEL[item.status] ?? "mcp.status.noAnswer")}</span>
                {session && <span className={meta}>{session}</span>}</li>;
            })}</ul>}
          {tools?.length ? <McpTools server={plugin ? plugin.server : name} tools={tools} /> : null}
        </div>
        {server?.problem && <p className={cn(caption, "mt-1 flex items-start gap-1.5 text-destructive")}><AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{t("mcp.problem", { problem: server.problem })}</span></p>}
        {server?.missingEnv?.length ? <p className={cn(caption, "mt-1 flex items-start gap-1.5 text-warn")}><TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{t("mcp.missingEnv", { names: server.missingEnv.join(", ") })}</span></p> : null}
        {error && !server?.problem && <p data-mcp-reason="" className={cn(caption, "mt-0.5 text-destructive")}>
          {isCommandNotFound(error) ? server?.target ? t("mcp.error.commandNotFound", { command: server.target }) : t("mcp.error.commandNotFoundBare") : t("mcp.error.reason", { error })}</p>}
        {/* Not when a session's own words above already say it needs sign-in. */}
        {oauthKey && !(oauth === "login-required" && needsAuth) && <p className={cn(meta, "mt-0.5 mb-0")}>{t(oauthKey)}</p>}
        {(oauthKey || (server?.oauth && needsAuth)) && server && !server.pending && <McpSignIn server={name} mutator={mutator} onStarted={onSignIn} />}
        {!server?.oauth && needsAuth && server && <p className={cn(meta, "mt-0.5 mb-0")}>{t("mcp.login.needsOauthBlock")}</p>}
        {reconnect.note && <p className={cn(meta, "mt-1 mb-0")} role="status">{say(reconnect.note)}</p>}
        {refusal && <p className={cn(caption, "mt-1 text-destructive")} role="alert">{say(refusal)}</p>}
      </div>
    </div>
  </li>;
}

/** One group of servers under its label; a server that left stays while it fades, and the group goes with its last one. */
function Group({ id, heading, rows, children }: { id: string; heading: string; rows: Row[]; children: (item: Row, exiting: boolean, motion?: string) => ReactNode }) {
  const appeared = useAppeared(rows.map(rowName), `mcp-${id}`);
  const shown = useExiting(rows, rowName);
  if (!shown.length) return null;
  return <section aria-labelledby={`mcp-${id}`} data-mcp-group={id}>
    <SectionHeading id={`mcp-${id}`} count={rows.length}>{heading}</SectionHeading>
    <ul className="m-0 list-none p-0">{shown.map(({ item, exiting }) => children(item, exiting, listMotion(exiting, appeared.has(item.name))))}</ul>
  </section>;
}

export function Mcp({ reload, mutator, ownerId }: { reload: number; mutator: Mutator; ownerId?: string | null }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource, refetch] = useResource<WebMcpView>("/mcp", reload, { keepLast: true });
  const value = resource.state === "ready" ? resource.value : undefined;
  const { restarting, onRestarted } = useRestartPolling(refetch);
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
  // The servers of config.json (then those removed from the file but still loaded), and those only a live session reports (tomo-internal, plugins).
  const groups = useMemo((): { config: Row[]; live: Row[] } => {
    if (!value) return { config: [], live: [] };
    const known = new Set(value.servers.map((server) => server.name));
    const removed = (value.removed ?? []).filter((name) => !known.has(name));
    for (const name of removed) known.add(name);
    const extra = [...new Set(value.live.sessions.flatMap((s) => (s.connections ?? []).map((c) => c.name)))].filter((name) => !known.has(name)).sort();
    return { config: [...value.servers.map((server) => ({ name: server.name, server })), ...removed.map((name) => ({ name, removed: true }))], live: extra.map((name) => ({ name })) };
  }, [value]);
  const none = !groups.config.length && !groups.live.length;
  const restartNeeded = !!value && (value.restartNeeded ?? (value.servers.some((server) => server.pending) || (value.removed?.length ?? 0) > 0));
  const tools = useMemo(() => new Map((value?.live.tools ?? []).map((entry) => [entry.server, entry.tools])), [value]);
  const note = cn(gutter, "mt-0 mb-[18px] text-[13px] leading-5 text-muted-foreground");
  return <>{value && <McpAdd mutator={mutator} onAdded={refetch} />}<Status resource={resource}>
    {value && <>
      {!none && (restartNeeded || restarting) && <McpRestartNotice mutator={mutator} started={restarting} onRestarted={onRestarted} />}
      {none ? null : !value.live.available ? <p className={note}>{t("mcp.liveUnavailable")}</p>
        : !value.live.sessions.length && <p className={note}>{t("mcp.noLiveSession")}</p>}
      <div className="space-y-[22px]">{([["config", t("mcp.group.config")], ["live", t("mcp.group.live")]] as const).map(([id, heading]) =>
        <Group key={id} id={id} heading={heading} rows={groups[id]}>{(item, exiting, motion) => <McpRow key={item.name} item={item} value={value} ownerId={ownerId} tools={tools.get(item.name)}
          mutator={mutator} refetch={refetch} onSignIn={() => setWatchingSince(Date.now())} exiting={exiting} motion={motion} />}</Group>)}</div>
      {none && <Empty icon={<Plug strokeWidth={1.75} />}>{value.live.available && !value.live.sessions.length ? t("mcp.emptyNoSession") : t("mcp.empty")}</Empty>}
    </>}
  </Status></>;
}
