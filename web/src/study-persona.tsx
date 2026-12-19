import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { FileText, Info, Pencil } from "lucide-react";
import type { WebPersonaFile, WebPersonaList, WebPersonaName } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { Text } from "./markdown.js";
import { useAgentName } from "./agent-name.js";
import { formatWhen, type Resource } from "./study-data.js";
import { useTranslation } from "./i18n/index.js";
import { card, meta, Status, type Mutator } from "./study-ui.js";

// i18n-dynamic: study:memory.self.role.*
// i18n-dynamic: study:memory.self.error.*

/**
 * The Memory page's Core self section (`docs/web-ui.md`, Memory): the
 * workspace's persona files, SOUL.md, AGENT.md, IDENTITY.md and CONTINUITY.md,
 * from `GET /api/v1/persona` (`src/web/persona-files.ts`). Each opens in a
 * reader whose Edit turns it into the whole file in a text box; Save writes it
 * (`PUT /api/v1/persona/<name>`) only if the file is still the version the
 * page loaded.
 */

export const PERSONA_ORDER = ["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"] as const satisfies readonly WebPersonaName[];
export const isPersonaFile = (name: string): name is WebPersonaName => (PERSONA_ORDER as readonly string[]).includes(name);

const ROLE = { "SOUL.md": "soul", "AGENT.md": "agent", "IDENTITY.md": "identity", "CONTINUITY.md": "continuity" } as const satisfies Record<WebPersonaName, string>;
/** The refusals a save can meet that have words of their own; anything else is "failed". */
const ERRORS = ["persona_changed", "persona_too_large", "persona_unreadable", "epoch_changed", "owner_setup_required"] as const;
const errorKey = (code: string) => (ERRORS as readonly string[]).includes(code) ? code as (typeof ERRORS)[number] : "failed";

/** What a file is for, in a few words. */
function useRole() {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  return (name: WebPersonaName) => t(`memory.self.role.${ROLE[name]}`, { agent });
}

/** What a card or the reader says under a file's name when it has no text to show. */
function useStateLine() {
  const { t } = useTranslation("study");
  return (file: WebPersonaFile) => file.missing ? t("memory.self.missing") : file.unreadable ? t("memory.self.unreadable") : file.tooLarge ? t("memory.self.tooLarge") : null;
}

/** The four files as cards, at the top of the Memory page. */
export function CoreSelf({ list, onOpen, when }: { list: WebPersonaList; onOpen: (name: WebPersonaName) => void; when: (ms: number) => string }) {
  const stateLine = useStateLine();
  const role = useRole();
  return <div className="grid grid-cols-4 gap-3 max-[900px]:grid-cols-2" data-memory-self>
    {list.files.filter((f) => isPersonaFile(f.name)).map((file) => <button key={file.name} type="button" data-press="card" data-memory-self-file={file.name} onClick={() => onOpen(file.name)}
      className={cn(card, "flex w-full min-w-0 flex-col justify-start px-4 py-3.5 text-left hover:bg-foreground/[0.03]")}>
      <span className="flex items-baseline gap-2"><span className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium">{file.name}</span>
        {file.modifiedAt !== undefined && <span className={cn(meta, "shrink-0")}>{when(file.modifiedAt)}</span>}</span>
      <span className="mt-1 block text-[13px] text-muted-foreground">{role(file.name)}</span>
      {stateLine(file) && <span className={cn(meta, "mt-1.5 block italic")}>{stateLine(file)}</span>}
    </button>)}
  </div>;
}

/** The four files beside the open one on a wide screen. */
export function CoreSelfSide({ list, current, onOpen }: { list: WebPersonaList; current: WebPersonaName; onOpen: (name: WebPersonaName) => void }) {
  const role = useRole();
  return <ul className={cn(card, "m-0 list-none space-y-0.5 p-1.5")}>
    {list.files.filter((f) => isPersonaFile(f.name)).map((file) => <li key={file.name}><button type="button" data-press="row" onClick={() => onOpen(file.name)} aria-current={current === file.name ? "true" : undefined}
      className={cn("block w-full rounded-lg px-2.5 py-2 text-left hover:bg-foreground/[0.06]", current === file.name && "bg-foreground/[0.08]")}>
      <span className="block truncate font-mono text-[13px] font-medium">{file.name}</span>
      <span className="mt-0.5 block text-[12px] leading-[1.45] text-muted-foreground">{role(file.name)}</span>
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
    {file && <article className={cn(card, "min-w-0 px-7 py-6 max-phone:px-5")} aria-label={name} data-memory-self-view={name}>
      <div className="mb-3.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-b pb-3">
        <h2 className="m-0 font-mono text-[13px] font-medium">{name}</h2>
        <span className="text-[13px] text-muted-foreground">{role(name)}</span>
        <span className="ml-auto flex items-center gap-2">
          {file.modifiedAt !== undefined && !edit && <span className={meta}>{t("memory.updated", { when: formatWhen(file.modifiedAt) })}</span>}
          {done && !edit && <span className={meta} role="status">{t("memory.self.saved")}</span>}
          {!edit && editable && <Button variant="outline" size="sm" className="h-7 rounded-lg px-2.5 text-[12px]" disabled={!writable} onClick={start} data-memory-self-edit>
            <Pencil className="size-3" aria-hidden="true" />{t("memory.self.edit")}</Button>}
        </span>
      </div>
      {edit ? <div className="space-y-3">
        <p role="note" className="m-0 flex gap-2 rounded-lg bg-secondary px-3 py-2 text-[13px]" data-memory-self-note>
          <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <span>{reloads ? t("memory.self.reloadNote") : t("memory.self.continuityNote")}</span></p>
        <Textarea ref={box} value={edit.draft} onChange={(e) => setEdit({ ...edit, draft: e.target.value })} onKeyDown={keys} spellCheck={false}
          aria-label={t("memory.self.editing", { name })} disabled={busy}
          className="max-h-[70dvh] min-h-[40dvh] resize-y overflow-y-auto rounded-lg bg-background px-3.5 py-3 font-mono text-[13px] leading-[1.6] md:text-[13px]" />
        {error && <p role="alert" className="m-0 flex flex-wrap items-center gap-x-2 text-[13px] text-destructive" data-memory-self-error={error}>
          {t(`memory.self.error.${error}`)}
          {error === "persona_changed" && <button type="button" onClick={loadLatest} className="text-primary hover:underline">{t("memory.self.loadLatest")}</button>}</p>}
        <div className="flex items-center gap-2">
          <Button size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={busy || !writable} onClick={() => void save()} data-memory-self-save>
            {busy ? t("memory.self.saving") : t("memory.self.save")}</Button>
          <Button variant="ghost" size="sm" className="h-8 rounded-lg px-3 text-[12px]" disabled={busy} onClick={() => { setEdit(null); setError(null); }}>{t("common:action.cancel")}</Button>
          <span className={cn(meta, "ml-auto max-phone:hidden")}>{t("memory.self.keys")}</span>
        </div>
      </div>
        : file.content !== undefined
          ? file.content.trim() ? <div className="markdown"><Text>{file.content}</Text></div> : <p className="m-0 text-[13px] text-muted-foreground italic">{t("memory.self.empty")}</p>
          : <p className="m-0 flex items-center gap-2 text-[13px] text-muted-foreground"><FileText className="size-4" strokeWidth={1.75} aria-hidden="true" />{stateLine(file)}</p>}
    </article>}
  </Status>;
}
