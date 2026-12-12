import { useState } from "react";
import { AlertCircle, Plus, Trash2 } from "lucide-react";
import { ApiError, mutate } from "./api.js";
import type { WebMcpEditResult, WebMcpServer } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Reveal } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useTranslation } from "./i18n/index.js";
import { deferred, say, type Message, type MessageKey } from "./i18n/message.js";
import { card, meta, type Mutator } from "./study-ui.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:mcp.edit.*

/** A name config.json takes for an MCP server (the daemon checks again). */
const NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** As the daemon's `editableName`: not "__proto__", ".", "..". */
const editable = (name: string) => NAME_RE.test(name) && name !== "__proto__" && name !== "." && name !== "..";

type Entry = Record<string, unknown>;
const isEntry = (value: unknown): value is Entry => typeof value === "object" && value !== null && !Array.isArray(value);
/** An entry, not a map of entries: it says how to reach the server (a map may hold a server named "command"). */
const looksLikeServer = (value: Entry) => typeof value.command === "string" || typeof value.url === "string" || typeof value.type === "string";

export type McpPaste = { servers: Record<string, Entry> } | { error: Message };

/**
 * What the owner pasted, as name → entry. Takes the `mcpServers` block of
 * Claude Desktop, Cursor and Claude Code (whole file or the block alone),
 * VS Code's `servers`, a bare map of entries, or one entry with its name
 * (`"name": { … }`, the braces around it optional). One entry without a
 * name takes `name`.
 */
export function parseMcpPaste(text: string, name = ""): McpPaste {
  const trimmed = text.trim().replace(/,\s*$/, "");
  if (!trimmed) return { error: deferred.t("study:mcp.edit.paste.empty") };
  let value: unknown;
  try { value = JSON.parse(trimmed); } catch {
    try { value = JSON.parse(`{${trimmed}}`); } catch { return { error: deferred.t("study:mcp.edit.paste.invalidJson") }; }
  }
  if (!isEntry(value)) return { error: deferred.t("study:mcp.edit.paste.noServers") };
  let map: unknown = value;
  // A wrapper, unless what it wraps is one server (then it is a server named so).
  const wrapped = (inner: unknown): inner is Entry => isEntry(inner) && !looksLikeServer(inner);
  if (wrapped(value.mcpServers)) map = value.mcpServers;
  else if (wrapped(value.servers)) map = value.servers;
  else if (isEntry(value.mcp) && wrapped(value.mcp.servers)) map = value.mcp.servers;
  if (!isEntry(map)) return { error: deferred.t("study:mcp.edit.paste.noServers") };
  if (looksLikeServer(map)) {
    if (!name.trim()) return { error: deferred.t("study:mcp.edit.paste.needsName") };
    map = { [name.trim()]: map };
  }
  const entries = Object.entries(map as Entry);
  if (!entries.length) return { error: deferred.t("study:mcp.edit.paste.noServers") };
  for (const [key, entry] of entries) {
    if (!editable(key)) return { error: deferred.t("study:mcp.edit.paste.badName") };
    if (!isEntry(entry) || !looksLikeServer(entry)) return { error: deferred.t("study:mcp.edit.paste.noServers") };
  }
  return { servers: Object.fromEntries(entries) as Record<string, Entry> };
}

/** A command line split into words as a shell would (quotes and backslashes; nothing expanded). */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let word = ""; let quote: string | null = null; let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      // In double quotes a backslash escapes only " \ $ and `, as in a shell.
      else if (c === "\\" && quote === "\"" && i + 1 < line.length && "\"\\$`".includes(line[i + 1]!)) word += line[++i];
      else word += c;
    } else if (c === "'" || c === "\"") { quote = c; started = true; }
    else if (c === "\\" && i + 1 < line.length) { word += line[++i]; started = true; }
    else if (/\s/.test(c)) { if (started) { words.push(word); word = ""; started = false; } }
    else { word += c; started = true; }
  }
  if (started) words.push(word);
  return words;
}

/** The form's three fields as one entry: a URL is a remote server, anything else a command to run. */
export function formEntry(name: string, target: string, oauth: boolean): McpPaste {
  const key = name.trim();
  if (!editable(key)) return { error: deferred.t("study:mcp.edit.form.badName") };
  const line = target.trim();
  if (!line) return { error: deferred.t("study:mcp.edit.form.noTarget") };
  if (/^https?:\/\//i.test(line)) return { servers: { [key]: { type: "http", url: line, ...(oauth ? { oauth: {} } : {}) } } };
  const [command, ...args] = splitCommandLine(line);
  if (!command) return { error: deferred.t("study:mcp.edit.form.noTarget") };
  return { servers: { [key]: { command, ...(args.length ? { args } : {}) } } };
}

const RESULT: Record<Exclude<WebMcpEditResult, { ok: true }>["error"], MessageKey> = {
  config_unreadable: "study:mcp.edit.result.unreadable", config_too_large: "study:mcp.edit.result.tooLarge", mcp_exists: "study:mcp.edit.result.exists", mcp_changed: "study:mcp.edit.result.changed",
  mcp_not_found: "study:mcp.edit.result.notFound", mcp_invalid: "study:mcp.edit.result.invalid", persist_failed: "study:mcp.edit.result.persistFailed",
};
const REQUEST_ERROR: Record<string, MessageKey> = {
  epoch_changed: "study:mcp.reconnect.restarted", owner_setup_required: "study:mcp.edit.result.noOwner", invalid_mcp_edit: "study:mcp.edit.result.refused",
};

/** Send one edit; what went wrong, worded at render, or null when it was written. */
async function send(path: string, method: "POST" | "PATCH" | "DELETE", body: unknown, mutator: Mutator): Promise<Message | null> {
  if (!mutator.bootstrap) return deferred.t("study:mcp.edit.result.failed");
  try {
    const value = await mutate<WebMcpEditResult>(path, method, { ...body as object, confirm: true }, mutator.bootstrap, mutator.refresh);
    if (value.ok) return null;
    return value.error === "mcp_invalid" ? deferred.t("study:mcp.edit.result.invalid", { name: value.name ?? "", problem: value.problem ?? "" })
      : deferred.t(RESULT[value.error] ?? "study:mcp.edit.result.failed", { name: value.name ?? "" });
  } catch (err) {
    return deferred.t(REQUEST_ERROR[err instanceof ApiError ? err.code : ""] ?? "study:mcp.edit.result.failed");
  }
}

/**
 * "Add a server": paste JSON (as Claude Desktop, Cursor or Claude Code write
 * it) or fill in a name and a command or URL. Written to config.json by the
 * daemon; loads after a restart, which the page then offers.
 */
export function McpAdd({ mutator, onAdded }: { mutator: Mutator; onAdded: () => void }) {
  const { t } = useTranslation(["study", "common"]);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"paste" | "form">("paste");
  const [paste, setPaste] = useState("");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [oauth, setOauth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Message | null>(null);
  const [added, setAdded] = useState<string[] | null>(null);
  const isUrl = /^https?:\/\//i.test(target.trim());
  const close = () => { setOpen(false); setNote(null); setPaste(""); setName(""); setTarget(""); setOauth(false); };
  const submit = async () => {
    const parsed = mode === "paste" ? parseMcpPaste(paste, name) : formEntry(name, target, oauth && isUrl);
    if ("error" in parsed) { setNote(parsed.error); return; }
    setBusy(true); setNote(null);
    try {
      const problem = await send("/mcp/servers", "POST", { servers: parsed.servers }, mutator);
      if (problem) { setNote(problem); return; }
      setAdded(Object.keys(parsed.servers)); close(); onAdded();
    } finally { setBusy(false); }
  };
  const writable = !!mutator.bootstrap && mutator.live;
  // The button and the form take each other's place, the one closing as the other opens.
  return <>
    <Reveal open={!open} className="pb-4"><div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button variant="outline" size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={!writable} onClick={() => { setAdded(null); setOpen(true); }}>
        <Plus className="size-3.5" />{t("mcp.edit.add.action")}</Button>
      {added && <span className={meta} role="status">{t("mcp.edit.add.done", { names: added.join(", "), count: added.length })}</span>}
    </div></Reveal>
    <Reveal open={open} className="pb-4"><section className={cn(card, "px-5 py-4")} aria-label={t("mcp.edit.add.title")}>
    <h2 className="m-0 mb-3 text-[14px] font-medium">{t("mcp.edit.add.title")}</h2>
    <Tabs value={mode} onValueChange={(value) => { setMode(value as "paste" | "form"); setNote(null); }}>
      <TabsList className="h-8">
        <TabsTrigger value="paste" className="text-[12px]">{t("mcp.edit.add.pasteTab")}</TabsTrigger>
        <TabsTrigger value="form" className="text-[12px]">{t("mcp.edit.add.formTab")}</TabsTrigger>
      </TabsList>
      <TabsContent value="paste" className="space-y-2">
        <label htmlFor="mcp-paste" className={cn(meta, "block")}>{t("mcp.edit.paste.label")}</label>
        <Textarea id="mcp-paste" value={paste} onChange={(event) => setPaste(event.target.value)} rows={8} spellCheck={false} autoComplete="off"
          className="font-mono text-[12px]" placeholder={t("mcp.edit.paste.placeholder")} />
        <p className={cn(meta, "m-0")}>{t("mcp.edit.paste.hint")}</p>
        <label htmlFor="mcp-paste-name" className={cn(meta, "block pt-2")}>{t("mcp.edit.paste.nameLabel")}</label>
        <Input id="mcp-paste-name" value={name} onChange={(event) => setName(event.target.value)} className="h-8 max-w-64 font-mono text-[12px]" autoComplete="off" spellCheck={false} />
      </TabsContent>
      <TabsContent value="form" className="space-y-2">
        <label htmlFor="mcp-form-name" className={cn(meta, "block")}>{t("mcp.edit.form.name")}</label>
        <Input id="mcp-form-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="github" className="h-8 max-w-64 font-mono text-[12px]" autoComplete="off" spellCheck={false} />
        <label htmlFor="mcp-form-target" className={cn(meta, "block")}>{t("mcp.edit.form.target")}</label>
        <Input id="mcp-form-target" value={target} onChange={(event) => setTarget(event.target.value)} placeholder="npx -y @modelcontextprotocol/server-memory" className="h-8 font-mono text-[12px]" autoComplete="off" spellCheck={false} />
        <label className={cn("flex items-center gap-2 text-[13px]", !isUrl && "opacity-50")}>
          <Switch size="sm" checked={oauth && isUrl} disabled={!isUrl} onCheckedChange={setOauth} />{t("mcp.edit.form.oauth")}</label>
        <p className={cn(meta, "m-0")}>{t("mcp.edit.form.hint")}</p>
      </TabsContent>
    </Tabs>
    {note && <p className="mt-3 mb-0 flex items-start gap-1.5 text-[13px] text-destructive" role="alert"><AlertCircle className="mt-0.5 size-3.5 shrink-0" />
      <span className="[overflow-wrap:anywhere]">{say(note)}</span></p>}
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <Button size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={busy || !writable} onClick={() => void submit()}>{busy ? t("mcp.edit.add.running") : t("mcp.edit.add.submit")}</Button>
      <Button variant="ghost" size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={busy} onClick={close}>{t("common:action.cancel")}</Button>
      <span className={meta}>{t("mcp.edit.add.restartNote")}</span>
    </div>
  </section></Reveal>
  </>;
}

/** On a configured server's card: turn it on or off (`enabled: false`), and remove it (confirmed first). */
export function McpEntryControls({ server, mutator, onDone }: { server: WebMcpServer; mutator: Mutator; onDone: () => void }) {
  const { t } = useTranslation(["study", "common"]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Message | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<Message | null>(null);
  const path = `/mcp/servers/${encodeURIComponent(server.name)}`;
  const writable = !!mutator.bootstrap && mutator.live && !!server.rev && editable(server.name);
  const toggle = async (enabled: boolean) => {
    setBusy(true); setNote(null);
    try { const problem = await send(path, "PATCH", { enabled, rev: server.rev }, mutator); setNote(problem); if (!problem) onDone(); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true); setError(null);
    try {
      const problem = await send(path, "DELETE", { rev: server.rev }, mutator);
      if (problem) { setError(problem); return; }
      setConfirm(false); onDone();
    } finally { setBusy(false); }
  };
  return <span className="inline-flex items-center gap-2">
    {note && <span className="text-[12px] text-destructive" role="alert">{say(note)}</span>}
    <Switch checked={server.enabled} disabled={busy || !writable} onCheckedChange={(next) => void toggle(next)}
      aria-label={server.enabled ? t("mcp.edit.toggle.off", { name: server.name }) : t("mcp.edit.toggle.on", { name: server.name })} />
    <Button variant="ghost" size="icon" className="size-7 rounded-lg text-muted-foreground hover:text-destructive" disabled={busy || !writable}
      aria-label={t("mcp.edit.remove.label", { name: server.name })} onClick={() => { setError(null); setConfirm(true); }}><Trash2 className="size-3.5" /></Button>
    <AlertDialog open={confirm} busy={busy} onOpenChange={(next) => { if (!next && !busy) { setConfirm(false); setError(null); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("mcp.edit.remove.confirmTitle", { name: server.name })}</AlertDialogTitle>
          <AlertDialogDescription>{t("mcp.edit.remove.confirmBody")}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{say(error)}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:action.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy} className="bg-destructive text-primary-foreground hover:bg-destructive/90" onClick={() => void remove()}>
            {busy ? t("mcp.edit.remove.running") : t("mcp.edit.remove.action")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </span>;
}
