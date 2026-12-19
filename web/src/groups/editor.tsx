import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, CircleAlert, Folder as FolderIcon, FolderLock, Plug, Plus, Wrench, X } from "lucide-react";
import { groupPolicyProblems, memoryFolderName, policySettings, TOMO_TOOL_NAMES, type GroupPolicyEntry, type PolicyProblem } from "../../../src/permissions/policy-config.js";
import { POLICY_LEVELS, policyLevel, policyOpenings, type PolicyLevel, type PolicyOpening } from "../../../src/permissions/policy-levels.js";
import type { PolicyMoveChange } from "../../../src/permissions/policy-edit.js";
import type { WebGroupPolicy, WebPolicyServer } from "../../../src/web/protocol.js";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger, Reveal } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { useTranslation } from "../i18n/index.js";
import "../i18n/ns-groups.js";
import { say, type Message } from "../i18n/message.js";
import { ANSWER_ONLY, foldersOf, MORE, notesFor, nothingToSave, untangled, withBudget, withFileWrite, withFolder, withLevel, withList, withMemory, withModel, withServers, withSubsessions, withTools, type Note, type Row } from "./draft.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: groups:level.*
// i18n-dynamic: groups:about.*
// i18n-dynamic: groups:row.*
// i18n-dynamic: groups:note.*
// i18n-dynamic: groups:fix.*
// i18n-dynamic: groups:from.*
// i18n-dynamic: groups:confirm.*
// i18n-dynamic: groups:older.*
// i18n-dynamic: groups:memory.*

const EXAMPLE_PATH = "~/Projects/garden";
const EXAMPLE_MEMORY = "work/";
/** What the model picker offers: Claude's aliases, which follow each new model. */
const MODEL_CHOICES = ["opus", "sonnet", "haiku", "fable"] as const;
const MODEL_NAMES: Record<string, string> = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };


const addButton = "-mr-2 h-7 gap-1 rounded-lg px-2 text-[12px] font-normal text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground max-phone:h-9 max-phone:text-[13px]";
const removeButton = "-mr-1.5 size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground max-phone:size-9 [&_svg:not([class*='size-'])]:size-3.5";

function NoteLine({ note, edit }: { note: Note; edit: (change: (entry: GroupPolicyEntry) => GroupPolicyEntry) => void }) {
  const { t } = useTranslation("groups");
  return <p role="alert" data-note={note.kind} className="m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] leading-relaxed text-destructive">
    <span className="inline-flex min-w-0 items-start gap-1.5"><CircleAlert aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" strokeWidth={1.75} />
      <span className="[overflow-wrap:anywhere]">{t(`note.${note.kind}`, { other: note.other ?? "" })}</span></span>
    {note.fix && <button type="button" className="cursor-pointer rounded-sm border-0 bg-transparent p-0 text-[12px] font-medium text-destructive underline decoration-destructive/40 underline-offset-[3px] hover:decoration-destructive max-phone:py-1.5"
      onClick={() => edit(note.fix!.apply)}>{t(`fix.${note.fix.kind}`)}</button>}
  </p>;
}

/** One setting: its name and at most one line about it, its control on the right, what it lists under it. */
function Setting({ id, title, hint, control, notes, edit, children }: { id: string; title: string; hint?: string; control?: ReactNode; notes: Note[]; edit: Parameters<typeof NoteLine>[0]["edit"]; children?: ReactNode }) {
  const own = notes.filter((n) => n.item === undefined);
  return <div className="py-3.5" data-setting={id}>
    <div className="flex min-h-7 items-center justify-between gap-4">
      <div className="min-w-0">
        <p id={`${id}-name`} className="m-0 text-[14px] leading-snug">{title}</p>
        {hint && <p id={`${id}-hint`} className="m-0 mt-0.5 text-[12px] leading-snug text-muted-foreground">{hint}</p>}
      </div>
      {control && <div className="shrink-0">{control}</div>}
    </div>
    <Reveal open={own.length > 0} className="space-y-1 pt-1.5">{own.map((note) => <NoteLine key={note.kind} note={note} edit={edit} />)}</Reveal>
    {children}
  </div>;
}

function Pick<T extends string>({ value, options, label, onPick, flush }: { flush?: boolean; value: T; options: readonly (readonly [T, string])[]; label: string; onPick: (value: T) => void }) {
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" aria-label={`${label}: ${options.find(([v]) => v === value)?.[1] ?? ""}`}
        className={cn("h-7 gap-1 rounded-lg px-2 text-[12px] font-normal text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground max-phone:h-9 max-phone:text-[13px]", flush && "-mr-2")}>
        {options.find(([v]) => v === value)?.[1]}<ChevronDown className="size-3" aria-hidden="true" /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="rounded-xl p-1">
      <DropdownMenuRadioGroup value={value} onValueChange={(next) => onPick(next as T)}>
        {options.map(([v, text]) => <DropdownMenuRadioItem key={v} value={v} className="rounded-lg py-2 text-[13px]">{text}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function Item({ icon, name, mono, aside, removeLabel, onRemove, notes, edit }: { icon: ReactNode; name: string; mono?: boolean; aside?: ReactNode; removeLabel: string; onRemove: () => void; notes: Note[]; edit: Parameters<typeof NoteLine>[0]["edit"] }) {
  const bad = notes.length > 0;
  return <li className="py-0.5">
    <div className="flex min-h-8 items-center gap-2">
      <span aria-hidden="true" className={cn("shrink-0 [&_svg]:size-4", bad ? "text-destructive" : "text-muted-foreground")}>{icon}</span>
      <span className={cn("min-w-0 flex-1 text-[13px] [overflow-wrap:anywhere]", mono && "font-mono text-[12.5px]", bad && "text-destructive")}>{name}</span>
      {aside}
      <Button variant="ghost" size="icon" className={removeButton} aria-label={removeLabel} onClick={onRemove}><X strokeWidth={1.75} /></Button>
    </div>
    {bad && <div className="space-y-1 pb-1 pl-6">{notes.map((note) => <NoteLine key={note.kind} note={note} edit={edit} />)}</div>}
  </li>;
}

/** "Add folder": a line that opens in place; Enter adds, Escape closes it. */
function AddFolder({ label, path, onPath, onAdd, onClose, example = EXAMPLE_PATH }: { label: string; path: string; onPath: (path: string) => void; onAdd: (path: string) => void; onClose: () => void; example?: string }) {
  const { t } = useTranslation("groups");
  const input = useRef<HTMLInputElement>(null);
  // Opened just now, not come back to with something in it: typing goes there.
  const opened = useRef(path === "");
  useEffect(() => { if (opened.current) input.current?.focus(); }, []);
  const submit = (event: FormEvent) => { event.preventDefault(); const value = path.trim().replace(/(.)\/+$/, "$1"); if (!value) return; onAdd(value); onClose(); };
  return <form onSubmit={submit} className="flex items-center gap-2 pt-1.5" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
    <Input ref={input} value={path} onChange={(e) => onPath(e.target.value)} aria-label={`${label}: ${t("add.path")}`} placeholder={example} maxLength={1024} autoComplete="off" autoCapitalize="off" spellCheck={false}
      className="h-8 flex-1 rounded-lg font-mono text-[12.5px] max-phone:h-10 max-phone:text-[16px]" />
    <Button type="submit" size="sm" variant="outline" className="h-8 rounded-lg px-3 text-[12px] max-phone:h-10" disabled={!path.trim()}>{t("add.submit")}</Button>
    <Button type="button" variant="ghost" size="icon" className={removeButton} aria-label={t("save.cancel")} onClick={onClose}><X strokeWidth={1.75} /></Button>
  </form>;
}

function AddServer({ servers, taken, onAdd }: { servers: WebPolicyServer[]; taken: readonly string[]; onAdd: (name: string) => void }) {
  const { t } = useTranslation("groups");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const left = servers.filter((s) => !taken.includes(s.name));
  const add = (value: string) => { onAdd(value); setName(""); setOpen(false); };
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><Button variant="ghost" className={addButton}><Plus className="size-3.5" />{t("add.server")}</Button></PopoverTrigger>
    <PopoverContent align="end" className="w-72 rounded-xl p-1.5" aria-label={t("add.server")}>
      {left.length === 0 ? <p className="m-0 px-2.5 py-2 text-[12px] text-muted-foreground">{t("add.none")}</p>
        : <ul className="m-0 max-h-60 list-none overflow-y-auto p-0">{left.map((server) => <li key={server.name}>
          <button type="button" data-press="row" onClick={() => add(server.name)} className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] text-foreground hover:bg-foreground/[0.06]">
            <span className="min-w-0 flex-1 truncate">{serverLabel(server.name)}</span><span className="shrink-0 text-[11px] text-muted-foreground">{t(`from.${server.from}`)}</span></button></li>)}</ul>}
      <form className="mt-1 flex gap-1.5 border-t px-1 pt-2 pb-0.5" onSubmit={(e) => { e.preventDefault(); if (name.trim()) add(name.trim()); }}>
        <Input value={name} onChange={(e) => setName(e.target.value)} aria-label={t("add.name")} placeholder={t("add.name")} maxLength={160} autoComplete="off" autoCapitalize="off" spellCheck={false} className="h-8 flex-1 rounded-lg text-[12.5px] max-phone:text-[16px]" />
        <Button type="submit" size="sm" variant="outline" className="h-8 rounded-lg px-2.5 text-[12px]" disabled={!name.trim()}>{t("add.submit")}</Button>
      </form>
    </PopoverContent>
  </Popover>;
}

/** "Limit tools": Tomo's own tools not off yet, by name. */
function AddTool({ taken, onAdd }: { taken: readonly string[]; onAdd: (name: string) => void }) {
  const { t } = useTranslation("groups");
  const [open, setOpen] = useState(false);
  const left = TOMO_TOOL_NAMES.filter((name) => !taken.includes(name));
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><Button variant="ghost" className={addButton} disabled={left.length === 0}><Plus className="size-3.5" />{t("add.tool")}</Button></PopoverTrigger>
    <PopoverContent align="end" className="w-64 rounded-xl p-1.5" aria-label={t("add.tool")}>
      <ul className="m-0 max-h-60 list-none overflow-y-auto p-0">{left.map((name) => <li key={name}>
        <button type="button" data-press="row" onClick={() => { onAdd(name); setOpen(false); }} className="flex min-h-9 w-full cursor-pointer items-center rounded-lg border-0 bg-transparent px-2.5 text-left font-mono text-[12.5px] text-foreground hover:bg-foreground/[0.06]">
          <span className="min-w-0 flex-1 truncate">{name}</span></button></li>)}</ul>
    </PopoverContent>
  </Popover>;
}

/** A daily amount in US dollars: what is typed is kept as typed, and goes into the entry once it is a number (empty: no budget). */
function Budget({ value, label, describedBy, onAmount }: { value: number | undefined; label: string; describedBy: string; onAmount: (amount: number | null) => void }) {
  const { t } = useTranslation("groups");
  const [text, setText] = useState(value === undefined ? "" : String(value));
  // Changed from outside (Cancel, another group's save): show that.
  useEffect(() => { setText((typed) => (Number(typed) === value || (typed === "" && value === undefined) ? typed : value === undefined ? "" : String(value))); }, [value]);
  return <label className="flex items-center gap-1 text-[13px] text-muted-foreground">
    <span aria-hidden="true">$</span>
    <Input type="number" inputMode="decimal" min={0} step="any" value={text} placeholder={t("budget.none")} aria-label={label} aria-describedby={describedBy}
      onChange={(e) => { const typed = e.target.value; setText(typed); if (typed.trim() === "") onAmount(null); else if (Number.isFinite(Number(typed))) onAmount(Number(typed)); }}
      className="h-8 w-28 rounded-lg text-right text-[13px] tabular-nums max-phone:h-10 max-phone:text-[16px]" />
  </label>;
}

/** `plugin:deploy:status` → `status`, `claude.ai Gmail` → `Gmail`: where it comes from is said beside it. */
export function serverLabel(name: string): string {
  return /^plugin:[^:]+:(.+)$/.exec(name)?.[1] ?? name.replace(/^claude\.ai /, "");
}

/** A server's name with where it comes from, when that is part of it: two plugins may each have a `status`. */
function serverName(name: string): string {
  const plugin = /^plugin:([^:]+):(.+)$/.exec(name);
  return plugin ? `${plugin[2]} · ${plugin[1]}` : name;
}

/** `level` null: the settings fit none (a hand-written mix); any pick settles it. What the picked one means shows at once; nothing counts before Save. */
function Levels({ level, onLevel, notes, edit }: { level: PolicyLevel | null; onLevel: (level: PolicyLevel) => void; notes: Note[]; edit: Parameters<typeof NoteLine>[0]["edit"] }) {
  const { t } = useTranslation("groups");
  const pill = useId();
  return <div className="py-1">
    <ToggleGroup type="single" value={level ?? ""} onValueChange={(v) => { if (v) onLevel(v as PolicyLevel); }} aria-label={t("level.heading")} className="isolate w-full max-w-[420px] rounded-xl bg-foreground/[0.05] p-0.5">
      {POLICY_LEVELS.map((value) => <ToggleGroupItem key={value} value={value}
        className="relative h-8 flex-1 rounded-[10px]! px-2 text-[13px] font-normal text-muted-foreground focus:z-auto focus-visible:z-auto hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:font-medium data-[state=on]:text-foreground max-phone:h-10">
        {value === level && <SelectionPill layoutId={pill} selected={level} radius={10} className={thumb} />}<span className={selectionContent}>{t(`level.${value}`)}</span></ToggleGroupItem>)}
    </ToggleGroup>
    {level && <p data-testid="level-about" className="m-0 mt-2 text-[12px] leading-relaxed text-muted-foreground" aria-live="polite">{t(`about.${level}`)}</p>}
    {notes.length > 0 && <div className="pt-2">{[...new Map(notes.map((note) => [note.kind, note])).values()].map((note) => <NoteLine key={note.kind} note={note} edit={edit} />)}</div>}
  </div>;
}

/** What is being changed, kept by the page while another group is looked at. `rev`: the version it was started from. */
export interface Draft { entry: GroupPolicyEntry; from: GroupPolicyEntry; rev: string; /** What the first level held, for coming back to it before a save. */ basic?: GroupPolicyEntry; /** Written, but the groups could not be read again since: shown as it is, not changed. */ saved?: boolean }
/** A folder being typed, not added yet: kept as a draft is. */
export interface Typed { row: "folders" | "blocked" | "shared"; path: string }
/** What the daemon said no to, for that very entry: the openings to confirm, or the problems it found; or a line. */
export interface Refused { entry: GroupPolicyEntry; problems?: PolicyProblem[]; openings?: PolicyOpening[]; message?: Message }

/** One group's permissions: the level, the settings of the first level, and the save bar once something changed. */
export function GroupEditor({ group, title, servers, draft, onDraft, typed, onTyped, writable, save, move }: {
  group: WebGroupPolicy; title: string; servers: WebPolicyServer[]; draft?: Draft; onDraft: (draft: Draft | undefined) => void;
  typed?: Typed; onTyped: (typed: Typed | undefined) => void;
  /** The daemon is there to save. */ writable: boolean;
  /** Undefined once it is saved. */
  save: (draft: Draft, accepted: PolicyOpening[]) => Promise<Refused | undefined>; move: () => Promise<Message | undefined>;
}) {
  const { t } = useTranslation("groups");
  const uid = useId();
  const older = group.source === "older";
  const entry = draft?.entry ?? group.entry;
  // Named in the older settings as well: a save settles it, also with nothing else changed.
  const twice = group.problems.some((p) => p.code === "named_twice");
  const [refused, setRefused] = useState<Refused>();
  const [message, setMessage] = useState<Message>();
  const level = policyLevel(entry);
  const settings = policySettings(entry);
  // The daemon's word on what it has judged (it sees the disk), the page's own check on anything typed since.
  const problems = useMemo(() => older ? []
    : refused?.problems && refused.entry === entry ? refused.problems
      : entry === group.entry ? group.problems.filter((p) => p.code !== "named_twice") : groupPolicyProblems(entry), [older, refused, entry, group]);
  const notes = useMemo(() => problems.flatMap((p) => notesFor(p, entry)), [problems, entry]);
  // What only the daemon sees may be mended on the disk: that can be tried again.
  const count = refused?.problems && refused.entry === entry ? 0 : problems.length;
  const mixed = notes.some((n) => n.row === "level");
  const basic = level === "basic" ? entry : draft?.basic ?? {};
  const adding = typed?.row ?? null;
  const setAdding = (row: Typed["row"] | null) => { if (row !== adding) onTyped(row ? { row, path: "" } : undefined); };
  const field = (row: Typed["row"]) => ({ path: adding === row ? typed!.path : "", onPath: (path: string) => onTyped({ row, path }), onClose: () => setAdding(null) });
  const [more, setMore] = useState(() => typed?.row === "blocked" || typed?.row === "shared" || MORE.some((row) => differs(row, entry)));
  // What was set somewhere else meanwhile is not left folded away.
  useEffect(() => { if (MORE.some((row) => differs(row, group.entry))) setMore(true); }, [group.rev, group.entry]);
  const [confirm, setConfirm] = useState<"save" | "move" | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = draft?.saved === true;
  const dirty = !saved && (!!draft || twice);
  const stale = !!draft && !saved && draft.rev !== group.rev;
  const at = (row: Row) => notes.filter((n) => n.row === row);
  const moreNotes = MORE.some((row) => at(row).length > 0);
  const edit = (change: (entry: GroupPolicyEntry) => GroupPolicyEntry) => {
    const next = change(entry), from = draft?.from ?? group.entry;
    setMessage(undefined);
    onDraft(nothingToSave(next, from) ? undefined : { entry: next, from, rev: draft?.rev ?? group.rev, basic });
  };
  const current: Draft = draft ?? { entry, from: group.entry, rev: group.rev };
  // Named twice, neither place counts for certain: everything is asked, as the daemon does.
  const opened = [...new Map([...policyOpenings(twice ? {} : current.from, entry), ...(refused?.entry === entry ? refused.openings ?? [] : [])].map((o) => [JSON.stringify(o), o])).values()];
  const run = async (accepted: PolicyOpening[]) => {
    setBusy(true); setMessage(undefined);
    try {
      const said = await save(current, accepted);
      setRefused(said); setMessage(said?.message);
      setConfirm(said?.openings ? "save" : null);
    } finally { setBusy(false); }
  };
  const runMove = async () => {
    setBusy(true); setMessage(undefined);
    try { setMessage(await move()); setConfirm(null); } finally { setBusy(false); }
  };
  // A control that goes with its row (an item removed, a way out taken, the save bar) hands the keyboard to its setting, else to the editor.
  const root = useRef<HTMLDivElement>(null);
  const last = useRef<Element | null>(null);
  useEffect(() => {
    if (!last.current || (document.activeElement && document.activeElement !== document.body)) return;
    const next = last.current.isConnected ? last.current.querySelector<HTMLElement>("button:not([disabled])") : null;
    (next ?? root.current)?.focus({ preventScroll: true });
    last.current = null;
  }, [entry, adding, busy]);
  const id = (row: string) => `${uid}-${row}`;
  const toggle = (row: "ask" | "commands" | "localhost" | "subsessions" | "fileWrite" | "core", on: boolean, change: (on: boolean) => (entry: GroupPolicyEntry) => GroupPolicyEntry) =>
    <Switch checked={on} onCheckedChange={(next) => edit(change(next))} aria-labelledby={`${id(row)}-name`} aria-describedby={`${id(row)}-hint`} />;
  const without = (key: "shell" | "localhost" | "outside" | "privateMemory", value?: unknown) => (e: GroupPolicyEntry): GroupPolicyEntry => {
    const next = { ...e }; delete next[key]; return value === undefined ? next : { ...next, [key]: value };
  };
  const folders = foldersOf(entry);
  const tools = settings.tomoToolsDeny;
  const toolsMode = tools.length === 0 ? "all" : tools.length === ANSWER_ONLY.length && ANSWER_ONLY.every((n) => tools.includes(n)) ? "answer" : "chosen";
  const visible = settings.memory.visible;
  const models = entry.model === undefined || (MODEL_CHOICES as readonly string[]).includes(entry.model) ? MODEL_CHOICES : [...MODEL_CHOICES, entry.model];

  const spending = <div className={cn("divide-y", level === "basic" && "border-b")}>
    <Setting id={id("budget")} title={t("row.budget")} hint={t("hint.budget")} notes={at("budget")} edit={edit}
      control={<Budget value={entry.budget?.dailyUsd} label={t("row.budget")} describedBy={`${id("budget")}-hint`} onAmount={(amount) => edit((e) => withBudget(e, amount))} />} />
    <Setting id={id("model")} title={t("row.model")} notes={at("model")} edit={edit}
      control={<Pick flush value={entry.model ?? ""} label={t("row.model")} options={[["", t("model.default")], ...models.map((m) => [m, MODEL_NAMES[m] ?? m] as const)]}
        onPick={(v) => edit((e) => withModel(e, v === "" ? null : v))} />} />
  </div>;

  const listed = <div className={"divide-y"}>
    <Setting id={id("folders")} title={t("row.folders")} notes={at("folders")} edit={edit}
      control={<Button variant="ghost" className={addButton} onClick={() => setAdding("folders")}><Plus className="size-3.5" />{t("add.folder")}</Button>}>
      {folders.length > 0 && <ul className="m-0 mt-1 list-none p-0">{folders.map((f) => <Item key={`${f.access}:${f.path}`} icon={<FolderIcon strokeWidth={1.75} />} mono name={f.path} removeLabel={t("remove", { name: f.path })} edit={edit}
        notes={at("folders").filter((n) => n.item === f.path)} onRemove={() => edit((e) => withFolder(e, f.path, null))}
        aside={<Pick value={f.access} label={t("access.label", { path: f.path })} options={[["read", t("access.read")], ["write", t("access.write")]]} onPick={(access) => edit((e) => withFolder(e, f.path, access))} />} />)}</ul>}
      <Reveal open={adding === "folders"}><AddFolder {...field("folders")} label={t("row.folders")} onAdd={(path) => edit((e) => withFolder(e, path, "write"))} /></Reveal>
    </Setting>
    <Setting id={id("servers")} title={t("row.servers")} hint={t("hint.servers")} notes={at("servers")} edit={edit}
      control={<AddServer servers={servers} taken={entry.mcpServers ?? []} onAdd={(name) => edit((e) => withServers(e, [...(e.mcpServers ?? []).filter((n) => n !== name), name]))} />}>
      {!!entry.mcpServers?.length && <ul className="m-0 mt-1 list-none p-0">{entry.mcpServers.map((name) => {
        const from = servers.find((s) => s.name === name)?.from;
        const added = !current.from.mcpServers?.includes(name);
        const says = from === "claudeai" ? t("server.summoned") : added && (from === "plugin" || from === "project") ? t("server.restart") : from === undefined || from === "config" || from === "session" ? undefined : t(`from.${from}`);
        return <Item key={name} icon={<Plug strokeWidth={1.75} />} name={serverName(name)} removeLabel={t("remove", { name: serverName(name) })} edit={edit}
          notes={at("servers").filter((n) => n.item === name)} onRemove={() => edit((e) => withServers(e, (e.mcpServers ?? []).filter((n) => n !== name)))}
          aside={says && <span className="text-[12px] text-muted-foreground">{says}</span>} />;
      })}</ul>}
    </Setting>
    <Setting id={id("ask")} title={t("row.ask")} hint={t("hint.ask")} notes={at("ask")} edit={edit}
      control={toggle("ask", settings.outside === "ask", (on) => without("outside", on ? undefined : "refuse"))} />
  </div>;

  const folded = <Collapsible open={more || moreNotes} onOpenChange={setMore}>
    <CollapsibleTrigger className="group flex w-fit cursor-pointer items-center gap-1.5 border-0 bg-transparent px-0 py-3 text-left text-[13px] text-muted-foreground hover:text-foreground">
      <ChevronRight aria-hidden="true" className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />{t("more")}</CollapsibleTrigger>
    <CollapsibleContent><div className={"divide-y"}>
      <Setting id={id("commands")} title={t("row.commands")} hint={t("hint.commands")} notes={at("commands")} edit={edit}
        control={toggle("commands", settings.shell !== "off", (on) => without("shell", on ? undefined : "off"))} />
      <Setting id={id("localhost")} title={t("row.localhost")} hint={t("hint.localhost")} notes={at("localhost")} edit={edit}
        control={toggle("localhost", settings.localhost, (on) => without("localhost", on ? true : undefined))} />
      <Setting id={id("memory")} title={t("row.memory")} notes={at("memory")} edit={edit}
        control={<Pick flush value={settings.privateMemory} label={t("row.memory")} options={[["blocked", t("memory.blocked")], ["not-loaded", t("memory.notLoaded")], ...(settings.privateMemory === "open" ? [["open", t("memory.open")] as const] : [])]}
          onPick={(v) => edit(without("privateMemory", v === "blocked" ? undefined : v))} />} />
      <Setting id={id("blocked")} title={t("row.blocked")} hint={t("hint.blocked")} notes={at("blocked")} edit={edit}
        control={<Button variant="ghost" className={addButton} aria-label={`${t("add.folder")}: ${t("row.blocked")}`} onClick={() => setAdding("blocked")}><Plus className="size-3.5" />{t("add.folder")}</Button>}>
        {settings.files.deny.length > 0 && <ul className="m-0 mt-1 list-none p-0">{settings.files.deny.map((path) => <Item key={path} icon={<FolderLock strokeWidth={1.75} />} mono name={path} removeLabel={t("remove", { name: path })} edit={edit}
          notes={at("blocked").filter((n) => n.item === path)} onRemove={() => edit((e) => withList(e, "deny", (e.files?.deny ?? []).filter((p) => p !== path)))} />)}</ul>}
        <Reveal open={adding === "blocked"}><AddFolder {...field("blocked")} label={t("row.blocked")} onAdd={(path) => edit((e) => withList(e, "deny", [...(e.files?.deny ?? []).filter((p) => p !== path), path]))} /></Reveal>
      </Setting>
      <Setting id={id("fileWrite")} title={t("row.fileWrite")} hint={t("hint.fileWrite")} notes={at("writing")} edit={edit}
        control={toggle("fileWrite", settings.fileWrite, (on) => (e) => withFileWrite(e, on))} />
      <Setting id={id("tools")} title={t("row.tools")} hint={t("hint.tools")} notes={at("tools")} edit={edit}
        control={<Pick flush value={toolsMode} label={t("row.tools")} options={[["all", t("tools.all")], ["answer", t("tools.answer")], ...(toolsMode === "chosen" ? [["chosen", t("tools.chosen", { count: tools.length })] as const] : [])]}
          onPick={(v) => { if (v !== "chosen") edit((e) => withTools(e, v === "all" ? [] : ANSWER_ONLY)); }} />}>
        {/* "Only answering" is one known set: named by its choice, not listed. */}
        {toolsMode === "chosen" && <ul className="m-0 mt-1 list-none p-0">{tools.map((name) => <Item key={name} icon={<Wrench strokeWidth={1.75} />} mono name={name} removeLabel={t("tools.turnOn", { name })} edit={edit}
          notes={at("tools").filter((n) => n.item === name)} onRemove={() => edit((e) => withTools(e, tools.filter((n) => n !== name)))} />)}</ul>}
        {toolsMode !== "answer" && <div className="flex justify-end pt-1"><AddTool taken={tools} onAdd={(name) => edit((e) => withTools(e, [...tools, name]))} /></div>}
      </Setting>
      <Setting id={id("shared")} title={t("row.shared")} hint={t("hint.shared")} notes={at("shared")} edit={edit}
        control={<Pick flush value={visible === "all" ? "all" : "chosen"} label={t("row.shared")} options={[["all", t("shared.all")], ["chosen", t("shared.chosen")]]}
          onPick={(v) => edit((e) => withMemory(e, v === "all" ? null : (e.memory?.visible ?? []), policySettings(e).memory.core))} />}>
        {visible !== "all" && <>
          {visible.length > 0 && <ul className="m-0 mt-1 list-none p-0">{(entry.memory?.visible ?? []).map((folder) => <Item key={folder} icon={<FolderIcon strokeWidth={1.75} />} mono name={folder} removeLabel={t("remove", { name: folder })} edit={edit}
            notes={at("shared").filter((n) => n.item === folder)} onRemove={() => edit((e) => withMemory(e, (e.memory?.visible ?? []).filter((f) => f !== folder), policySettings(e).memory.core))} />)}</ul>}
          {visible.length === 0 && <p className="m-0 mt-1 text-[12px] text-muted-foreground">{t("shared.none")}</p>}
          {adding !== "shared" && <div className="flex justify-end pt-1"><Button variant="ghost" className={addButton} aria-label={`${t("add.folder")}: ${t("row.shared")}`} onClick={() => setAdding("shared")}><Plus className="size-3.5" />{t("add.folder")}</Button></div>}
          <Reveal open={adding === "shared"}><AddFolder {...field("shared")} label={t("row.shared")} example={EXAMPLE_MEMORY}
            onAdd={(folder) => edit((e) => withMemory(e, [...(e.memory?.visible ?? []).filter((f) => memoryFolderName(f) !== memoryFolderName(folder)), folder], policySettings(e).memory.core))} /></Reveal>
        </>}
      </Setting>
      <Setting id={id("core")} title={t("row.core")} hint={t("hint.core")} notes={at("core")} edit={edit}
        control={toggle("core", settings.memory.core, (on) => (e) => withMemory(e, policySettings(e).memory.visible === "all" ? null : (e.memory?.visible ?? []), on))} />
    </div></CollapsibleContent>
  </Collapsible>;

  return <div ref={root} tabIndex={-1} data-testid="group-editor" className="flex min-w-0 flex-col gap-1 outline-none"
    onClickCapture={(event) => { last.current = (event.target as Element).closest("[data-setting]") ?? root.current; }}>
    {older && <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl bg-muted px-4 py-3 text-[13px]">
      <span className="min-w-0 flex-1 basis-48">{t("older.title")}{message && <span role="alert" className="mt-0.5 block text-[12px] text-destructive">{say(message)}</span>}</span>
      <Button size="sm" className="h-8 rounded-lg px-3 text-[12px] max-phone:h-9" disabled={!writable || busy || !group.move} onClick={() => setConfirm("move")}>{t("older.action")}</Button></div>}
    {twice && <p className="m-0 mb-2 rounded-xl bg-muted px-4 py-3 text-[13px]">{t("problem.twice")}</p>}
    {/* An older group is shown as it is (disabled, so still read out), and changed here once it has moved. While a save runs nothing is: the answer is about what was sent. */}
    <fieldset disabled={older || saved} inert={busy} aria-label={title} className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
      <Levels level={mixed ? null : level} notes={at("level")} edit={edit} onLevel={(next) => {
        setAdding(null);
        if (mixed) edit((e) => (next === "basic" ? untangled(e) : withLevel({}, next, {})));
        else if (next !== level) edit((e) => withLevel(e, next, basic));
      }} />
      {/* On both levels with limits: "me" has them anyway. Its tasks get the level's limits, so it sits with the level. */}
      <Reveal open={!mixed && level !== "me"}><div className="border-b">
        <Setting id={id("subsessions")} title={t("row.subsessions")} hint={t("hint.subsessions")} notes={at("subsessions")} edit={edit}
          control={toggle("subsessions", settings.subsessions, (on) => (e) => withSubsessions(e, on))} />
      </div></Reveal>
      {/* Spending, not access: on every level, the owner's equal's too. */}
      <Reveal open={!mixed}>{spending}</Reveal>
      <Reveal open={level === "basic"}>{listed}{folded}</Reveal>
    </fieldset>
    {/* In reach wherever the page is scrolled to; the settings end above it. */}
    {saved && <p role="status" className="m-0 border-t py-3 text-[12px] text-muted-foreground">{t("save.unread")}</p>}
    <div className="sticky bottom-0 z-10 bg-background"><Reveal open={dirty && !older}><div data-testid="save-bar" className="flex flex-wrap items-center justify-end gap-2 border-t py-3">
      <span role="status" className={cn("mr-auto min-w-0 text-[12px]", problems.length || stale || message ? "text-destructive" : "text-muted-foreground")}>
        {stale ? <>{t("save.changed")} <button type="button" className="cursor-pointer border-0 bg-transparent p-0 text-[12px] font-medium text-destructive underline underline-offset-[3px]" onClick={() => { setMessage(undefined); onDraft(undefined); }}>{t("save.reload")}</button></>
          : message ? say(message) : problems.length ? t("save.toFix", { count: problems.length }) : writable ? t("save.unsaved") : t("save.offline")}</span>
      {draft && <Button variant="ghost" size="sm" className="h-8 rounded-lg px-3 text-[13px] font-normal max-phone:h-10" disabled={busy} onClick={() => { setAdding(null); setMessage(undefined); onDraft(undefined); }}>{t("save.cancel")}</Button>}
      <Button size="sm" className="h-8 rounded-lg px-4 text-[13px] max-phone:h-10" disabled={count > 0 || busy || stale || !writable} onClick={() => { if (opened.length) setConfirm("save"); else void run([]); }}>{busy && confirm === null ? t("save.running") : t("save.action")}</Button>
    </div></Reveal></div>
    <AlertDialog open={confirm !== null} busy={busy} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
      <AlertDialogContent className="text-left">
        {confirm === "move" ? <MoveBody title={title} changes={group.move?.changes ?? []} />
          : <OpensBody title={title} opened={opened} clears={level !== "basic" && (foldersOf(current.from).length > 0 || !!current.from.files?.deny?.length || !!current.from.mcpServers?.length)} />}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("save.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={() => void (confirm === "move" ? runMove() : run(opened))}>{confirm === "move" ? (busy ? t("older.running") : t("older.confirm")) : busy ? t("save.running") : t("confirm.action")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

function differs(row: Row, entry: GroupPolicyEntry): boolean {
  const s = policySettings(entry);
  if (s.shell === "unsandboxed") return false;
  switch (row) {
    case "commands": return s.shell === "off";
    case "localhost": return s.localhost;
    case "memory": return s.privateMemory !== "blocked";
    case "writing": return !s.fileWrite;
    case "tools": return s.tomoToolsDeny.length > 0;
    case "shared": return s.memory.visible !== "all";
    case "core": return !s.memory.core;
    default: return s.files.deny.length > 0;
  }
}

/** What a question is about, line by line: in the dialog's description, so it is read out with it. */
function Lines({ lead, items }: { lead?: string; items: string[] }) {
  return <AlertDialogDescription className="max-h-[50vh] overflow-y-auto">
    {lead && <span className="mb-3 block">{lead}</span>}
    {items.length > 0 && <span className="block space-y-1.5 rounded-xl bg-muted px-4 py-3 text-[13px] leading-snug text-foreground">{items.map((item) => <span key={item} data-line className="block [overflow-wrap:anywhere]">{item} </span>)}</span>}
  </AlertDialogDescription>;
}
function OpensBody({ title, opened, clears }: { title: string; opened: PolicyOpening[]; /** A wider level leaves no list behind. */ clears: boolean }) {
  const { t } = useTranslation("groups");
  return <AlertDialogHeader className="gap-3 text-left"><AlertDialogTitle>{t("confirm.title", { group: title })}</AlertDialogTitle>
    <Lines items={[...opened.flatMap((o) => o.kind === "server" ? [t("confirm.server", { name: serverName(o.name) })]
      : o.kind === "mac" ? [t("confirm.mac"), t("confirm.macMemory")] : o.kind === "me" ? [t("confirm.me"), t("confirm.meRestart")] : [t(`confirm.${o.kind}`)]),
    ...(clears ? [t("confirm.lists")] : [])]} /></AlertDialogHeader>;
}
function MoveBody({ title, changes }: { title: string; changes: PolicyMoveChange[] }) {
  const { t } = useTranslation("groups");
  return <AlertDialogHeader className="text-left"><AlertDialogTitle>{t("older.confirmTitle", { group: title })}</AlertDialogTitle>
    <Lines lead={changes.length ? t("older.changes") : t("older.same")} items={changes.map((c) => t(`older.${c.kind}`, { path: "path" in c ? c.path : "" }))} /></AlertDialogHeader>;
}
