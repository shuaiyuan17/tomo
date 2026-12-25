import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Coffee, Heart, IdCard, Info, Pencil, Workflow, type LucideIcon } from "lucide-react";
import type { WebPersonaFile, WebPersonaList, WebPersonaName } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { Text } from "./markdown.js";
import { useAgentName } from "./agent-name.js";
import { formatWhen, type Resource } from "./study-data.js";
import { useTranslation } from "./i18n/index.js";
import { gutter, meta, row, rowHover, Status, type Mutator } from "./study-ui.js";

// i18n-dynamic: study:memory.self.role.*
// i18n-dynamic: study:memory.self.error.*

/**
 * The Memory page's Core self section (`docs/web-ui.md`, Memory): the
 * workspace's persona files, SOUL.md, AGENT.md, IDENTITY.md and CONTINUITY.md,
 * from `GET /api/v1/persona` (`src/web/persona-files.ts`). Each opens in a
 * reader whose Edit turns it into the whole file in a text box; Save writes it
 * (`PUT /api/v1/persona/<name>`) only if the file is still the version the
 * page loaded.
 *
 * Also what this page's lists and readers are built from, shared with the rest
 * of Memory (`study-memory.tsx`, which imports this file).
 */

/** A row that opens what it names: its face, then its lines. */
export const rowButton = cn(row, rowHover, "flex min-w-0 flex-1 items-start gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset");
/** A list of such rows: two columns where the page is wide enough for both to read well. */
export const rowList = "m-0 grid list-none grid-cols-1 gap-x-3 gap-y-px p-0 @min-[640px]/study:grid-cols-2";
/** A compact row of the list beside an open file; the open one is `aria-current`. */
export const sideRow = "block w-full rounded-[10px] px-3 py-2 text-left outline-none transition-colors hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-[current=true]:bg-foreground/[0.07]";
/** An open file and, where the page is wide enough for both, the list it came from beside it. */
export const besideGrid = "grid grid-cols-1 items-start gap-x-6 @min-[800px]/study:grid-cols-[208px_minmax(0,1fr)]";
export const besideList = "sticky top-0 hidden max-h-[calc(100dvh-170px)] overflow-y-auto [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin] @min-[800px]/study:block";
/** An open file's column, about 70 characters of prose wide (`.reading` holds its paragraphs to that too), so its header, a note and its text end on one edge. */
export const reader = cn(gutter, "min-w-0 max-w-[600px]");
export const readerText = "markdown reading";
/** A small label without an edge: one step of tint says what kind. */
export const chip = "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] leading-5 whitespace-nowrap";
export const chipTint = { plain: "bg-foreground/[0.07] text-muted-foreground", changed: "bg-changed/[0.14] text-changed", check: "bg-warn/[0.13] text-warn" } as const;
/** A text link in a heading or a caption; on a touch screen its target is larger than its words. */
export const textLink = "relative inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded text-[12px] leading-[18px] text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5";

/** What a row starts with: an icon on a tinted square. */
export function Face({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return <span aria-hidden="true" className={cn("mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg", className ?? "bg-foreground/[0.06] text-muted-foreground")}>
    <Icon className="size-[18px]" strokeWidth={1.75} /></span>;
}

/** Caption fragments on one wrapping line, a middle dot between them; the dot stays with the fragment before it, so no line starts with one. */
export function Dots({ className, children }: { className?: string; children: ReactNode[] }) {
  const parts = children.filter(Boolean);
  if (!parts.length) return null;
  return <span className={cn(meta, "flex flex-wrap items-baseline gap-x-1.5", className)}>
    {parts.map((part, i) => <span key={i} className="inline-flex min-w-0 items-baseline gap-x-1.5">{part}{i < parts.length - 1 && <span aria-hidden="true">·</span>}</span>)}</span>;
}

const PERSONA_ORDER = ["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"] as const satisfies readonly WebPersonaName[];
export const isPersonaFile = (name: string): name is WebPersonaName => (PERSONA_ORDER as readonly string[]).includes(name);

const ROLE = { "SOUL.md": "soul", "AGENT.md": "agent", "IDENTITY.md": "identity", "CONTINUITY.md": "continuity" } as const satisfies Record<WebPersonaName, string>;
const ICON = { "SOUL.md": Heart, "AGENT.md": Workflow, "IDENTITY.md": IdCard, "CONTINUITY.md": Coffee } as const satisfies Record<WebPersonaName, LucideIcon>;
/** The refusals a save can meet that have words of their own; anything else is "failed". */
const ERRORS = ["persona_changed", "persona_too_large", "persona_unreadable", "epoch_changed", "owner_setup_required"] as const;
const errorKey = (code: string) => (ERRORS as readonly string[]).includes(code) ? code as (typeof ERRORS)[number] : "failed";

/** What a file is for, in a few words. */
function useRole() {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  return (name: WebPersonaName) => t(`memory.self.role.${ROLE[name]}`, { agent });
}

/** What a row or the reader says under a file's name when it has no text to show. */
function useStateLine() {
  const { t } = useTranslation("study");
  return (file: WebPersonaFile) => file.missing ? t("memory.self.missing") : file.unreadable ? t("memory.self.unreadable") : file.tooLarge ? t("memory.self.tooLarge") : null;
}

/** A file's length as a caption: its lines, the last one's line break not counted as another. */
const lineCount = (content: string) => content.replace(/\n$/, "").split("\n").length;

/** The four files as rows, at the top of the Memory page: what each is, then how long it is and when it changed, or why it has no text. */
export function CoreSelf({ list, onOpen, when }: { list: WebPersonaList; onOpen: (name: WebPersonaName) => void; when: (ms: number) => string }) {
  const { t } = useTranslation("study");
  const stateLine = useStateLine();
  const role = useRole();
  return <ul className={rowList} data-memory-self>
    {list.files.filter((f) => isPersonaFile(f.name)).map((file) => {
      const state = stateLine(file);
      return <li key={file.name} className="flex min-w-0">
        <button type="button" data-press="row" data-memory-self-file={file.name} onClick={() => onOpen(file.name)} className={rowButton}>
          <Face icon={ICON[file.name]} className={file.content !== undefined ? "bg-primary/[0.12] text-primary" : undefined} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[13px] leading-5 font-medium">{file.name}</span>
            <span className="mt-0.5 block text-[13px] leading-[19px] text-muted-foreground">{role(file.name)}</span>
            {state ? <span className={cn(meta, "mt-0.5 block")}>{state}</span>
              : <Dots className="mt-0.5">
                {file.content !== undefined && (file.content.trim() ? <span className="tabular-nums">{t("memory.self.lines", { count: lineCount(file.content) })}</span> : t("memory.self.empty"))}
                {file.modifiedAt !== undefined && when(file.modifiedAt)}
              </Dots>}
          </span>
        </button>
      </li>;
    })}
  </ul>;
}

/** The four files beside the open one on a wide page. */
export function CoreSelfSide({ list, current, onOpen }: { list: WebPersonaList; current: WebPersonaName; onOpen: (name: WebPersonaName) => void }) {
  const role = useRole();
  return <ul className="m-0 list-none space-y-px p-0">
    {list.files.filter((f) => isPersonaFile(f.name)).map((file) => <li key={file.name}><button type="button" data-press="row" onClick={() => onOpen(file.name)} aria-current={current === file.name ? "true" : undefined} className={sideRow}>
      <span className="block truncate font-mono text-[12.5px] leading-5 font-medium">{file.name}</span>
      <span className="block text-[12px] leading-[17px] text-muted-foreground">{role(file.name)}</span>
    </button></li>)}
  </ul>;
}

/** One persona file: read, or edited whole. */
export function PersonaFileView({ name, persona, refetch, mutator }: { name: WebPersonaName; persona: Resource<WebPersonaList>; refetch: () => void; mutator: Mutator }) {
  const { t } = useTranslation(["study", "common"]);
  const stateLine = useStateLine();
  const role = useRole();
  const loaded = persona.state === "ready" ? persona.value.files.find((f) => f.name === name) : undefined;
  // A save answers with the file as written: shown at once, until the list read after it has it too.
  const [saved, setSaved] = useState<WebPersonaFile | null>(null);
  const file = saved?.name === name ? saved : loaded;
  // Until the list has caught up with it (or with a later change made elsewhere).
  useEffect(() => { if (saved && loaded && (loaded.modifiedAt ?? 0) >= (saved.modifiedAt ?? 0)) setSaved(null); }, [loaded, saved]);
  /** The draft and the version it started from (null: the file was missing); null while reading. */
  const [edit, setEdit] = useState<{ draft: string; rev: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof errorKey> | null>(null);
  const [done, setDone] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // Another file opened: leave its draft behind.
  useEffect(() => { setEdit(null); setError(null); setDone(false); setSaved(null); }, [name]);
  const editing = edit !== null;
  useEffect(() => { if (editing) box.current?.focus(); }, [editing]);
  const writable = !!mutator.bootstrap && mutator.live && !!mutator.bootstrap.ownerId;
  const editable = !!file && (file.content !== undefined || !!file.missing);
  const start = () => { if (!file || !editable) return; setEdit({ draft: file.content ?? "", rev: file.rev ?? null }); setError(null); setDone(false); };
  const save = async () => {
    if (!edit || busy || !mutator.bootstrap) return;
    setBusy(true); setError(null);
    try {
      const value = await mutate<WebPersonaFile>(`/persona/${encodeURIComponent(name)}`, "PUT", { content: edit.draft, rev: edit.rev, confirm: true }, mutator.bootstrap, mutator.refresh);
      setSaved(value); setEdit(null); setDone(true); refetch();
    } catch (err) {
      setError(errorKey(err instanceof ApiError ? err.code : ""));
    } finally { setBusy(false); }
  };
  /** After a refusal because the file changed: its newest text in the box (the draft is replaced). */
  const loadLatest = () => { setEdit(null); setError(null); setSaved(null); refetch(); };
  const keys = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); }
    else if (event.key === "Escape" && !busy) { event.preventDefault(); setEdit(null); setError(null); }
  };
  const reloads = name !== "CONTINUITY.md";
  return <Status resource={file ? { state: "ready", value: file } : persona}>
    {file && <article className={reader} aria-label={name} data-memory-self-view={name}>
      <header className="mb-4 flex min-h-7 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h2 className="m-0 font-mono text-[13px] leading-5 font-medium">{name}</h2>
        <span className="text-[13px] leading-5 text-muted-foreground">{role(name)}</span>
        <span className="ml-auto flex items-center gap-2.5">
          {file.modifiedAt !== undefined && !edit && <span className={meta}>{t("memory.updated", { when: formatWhen(file.modifiedAt) })}</span>}
          {done && !edit && <span className={cn(meta, "text-primary")} role="status">{t("memory.self.saved")}</span>}
          {!edit && editable && <Button variant="ghost" size="sm" disabled={!writable} onClick={start} data-memory-self-edit
            className="h-7 gap-1.5 rounded-lg bg-foreground/[0.06] px-2.5 text-[12.5px] hover:bg-foreground/[0.1] dark:hover:bg-foreground/[0.1] pointer-coarse:h-9 pointer-coarse:px-3">
            <Pencil className="size-3" aria-hidden="true" />{t("memory.self.edit")}</Button>}
        </span>
      </header>
      {edit ? <div>
        <Textarea ref={box} value={edit.draft} onChange={(e) => setEdit({ ...edit, draft: e.target.value })} onKeyDown={keys} spellCheck={false}
          aria-label={t("memory.self.editing", { name })} disabled={busy}
          className="max-h-[70dvh] min-h-[40dvh] resize-y overflow-y-auto rounded-lg bg-card px-3.5 py-3 font-mono text-[13px] leading-[1.6] shadow-none md:text-[13px]" />
        <p role="note" className={cn(meta, "mt-2 mb-0 flex gap-1.5")} data-memory-self-note>
          <Info className="mt-[2px] size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <span>{reloads ? t("memory.self.reloadNote") : t("memory.self.continuityNote")}</span></p>
        {error && <p role="alert" className="mt-2 mb-0 flex flex-wrap items-center gap-x-2 text-[13px] leading-5 text-destructive" data-memory-self-error={error}>
          {t(`memory.self.error.${error}`)}
          {error === "persona_changed" && <button type="button" onClick={loadLatest} className={cn(textLink, "text-[13px]")}>{t("memory.self.loadLatest")}</button>}</p>}
        <div className="mt-3.5 flex items-center gap-1.5">
          <Button size="sm" className="h-8 rounded-lg px-3.5 text-[13px] pointer-coarse:h-9" disabled={busy || !writable} onClick={() => void save()} data-memory-self-save>
            {busy ? t("memory.self.saving") : t("memory.self.save")}</Button>
          <Button variant="ghost" size="sm" className="h-8 rounded-lg px-3 text-[13px] text-muted-foreground hover:text-foreground pointer-coarse:h-9" disabled={busy} onClick={() => { setEdit(null); setError(null); }}>{t("common:action.cancel")}</Button>
          <span className={cn(meta, "ml-auto max-phone:hidden")}>{t("memory.self.keys")}</span>
        </div>
      </div>
        : file.content !== undefined
          ? file.content.trim() ? <div className={readerText}><Text>{file.content}</Text></div> : <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("memory.self.empty")}</p>
          : <p className="m-0 text-[13px] leading-5 text-muted-foreground">{stateLine(file)}</p>}
    </article>}
  </Status>;
}
