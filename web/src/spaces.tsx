import { useEffect, useState, type FormEvent } from "react";
import { FilePenLine, PencilLine, Pin, PinOff, Plus } from "lucide-react";
import type { WebSession } from "../../src/web/protocol.js";
import { MAX_SPACE_TITLE_CHARS } from "../../src/spaces/limits.js";
import { ApiError, createSpace, saveSpaceInstructions, spaceInstructions, updateSpace } from "./api.js";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { useTranslation } from "./i18n/index.js";
import type { WebStore } from "./use-web.js";
import { useWebSelector } from "./use-web.js";
import { cn } from "@/lib/utils";

const row = "relative h-8 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground aria-[current=page]:bg-foreground/[0.08] aria-[current=page]:font-medium aria-[current=page]:text-foreground max-phone:h-10 max-phone:text-[14px]";
const small = "h-7 rounded-lg px-2 text-[12px] font-normal text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground max-phone:h-9";
const iconOnly = "size-7 rounded-lg text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground max-phone:size-9 [&_svg:not([class*='size-'])]:size-3.5";

// i18n-dynamic: common:spaces.error.*
const SPACE_ERRORS = ["space_title_invalid", "space_limit", "space_changed", "space_instructions_too_large"] as const;

type SpaceErrorKey = (typeof SPACE_ERRORS)[number] | "other";

/** Kept in state as a key, worded at render (a language switch rewords it). */
function errorKey(err: unknown): SpaceErrorKey {
  return SPACE_ERRORS.find((known) => err instanceof ApiError && err.code === known) ?? "other";
}

/**
 * The sidebar's spaces: the pinned ones as places to go, "New space", and
 * for the space on screen its instructions, pin and name. Every space is in
 * the conversation picker too.
 */
export function SpacesSection({ store, sessions, session, onOpen }: {
  store: WebStore; sessions: WebSession[]; session?: WebSession;
  /** Show this conversation. */ onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const pinned = sessions.filter((s) => s.kind === "space" && s.pinned);
  const current = session?.kind === "space" ? session : undefined;
  return <section aria-labelledby="spaces-heading" className="mt-5 flex flex-col gap-0.5">
    <div className="mb-1 flex items-center justify-between gap-2 px-0.5">
      <p id="spaces-heading" className="eyebrow">{t("spaces.heading")}</p>
      <NewSpace store={store} onCreated={onOpen} />
    </div>
    {pinned.map((s) => <Button key={s.id} variant="ghost" data-press="row" className={row} aria-current={s.id === session?.id ? "page" : undefined} onClick={() => onOpen(s.id)}>
      <Pin aria-hidden="true" strokeWidth={1.75} /><span className="truncate" title={s.title}>{s.title}</span></Button>)}
    {pinned.length === 0 && !current && <p className="m-0 px-0.5 text-[12px] leading-relaxed text-muted-foreground">{t("spaces.empty")}</p>}
    {current && <div className="mt-1 flex items-center gap-0.5 px-0.5">
      <Instructions key={current.id} store={store} space={current} />
      <Rename key={`rename-${current.id}`} store={store} space={current} />
      <PinToggle store={store} space={current} />
    </div>}
  </section>;
}

function NewSpace({ store, onCreated }: { store: WebStore; onCreated: (id: string) => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SpaceErrorKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bootstrap || busy || !title.trim()) return;
    setBusy(true); setError(null);
    try {
      const { id } = await createSpace(title.trim(), bootstrap, store.refreshBootstrap);
      setOpen(false); setTitle("");
      // The new space is in the next catalog; until it arrives the picker keeps the current one.
      await store.refreshBootstrap().catch(() => undefined);
      onCreated(id);
    } catch (err) { setError(errorKey(err)); } finally { setBusy(false); }
  };
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setError(null); }}>
    <Tip label={t("spaces.new")}><span className="inline-flex"><PopoverTrigger asChild>
      <Button variant="ghost" size="icon" aria-label={t("spaces.new")} disabled={!bootstrap?.ownerId}
        className="size-7 rounded-lg text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground max-phone:size-9"><Plus strokeWidth={1.75} /></Button>
    </PopoverTrigger></span></Tip>
    <PopoverContent align="end" className="w-64 rounded-xl p-3 text-[13px]">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2.5">
        <label htmlFor="space-title" className="font-medium">{t("spaces.nameLabel")}</label>
        <Input id="space-title" autoFocus value={title} maxLength={MAX_SPACE_TITLE_CHARS} placeholder={t("spaces.namePlaceholder")}
          onChange={(e) => setTitle(e.target.value)} className="h-9 text-[16px] md:text-[13px]" />
        <p className="m-0 text-[12px] leading-relaxed text-muted-foreground">{t("spaces.newNote")}</p>
        {error && <p role="alert" className="m-0 text-[12px] text-destructive">{t(`spaces.error.${error}`)}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-8 rounded-lg text-[12px]" onClick={() => setOpen(false)}>{t("spaces.cancel")}</Button>
          <Button type="submit" size="sm" className="h-8 rounded-lg text-[12px]" disabled={busy || !title.trim()}>{t("spaces.create")}</Button>
        </div>
      </form>
    </PopoverContent>
  </Popover>;
}

/** The space's instructions: the whole of its prompt. Saving starts its next conversation on them. */
function Instructions({ store, space }: { store: WebStore; space: WebSession }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ text: string; rev: string } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<SpaceErrorKey | "saved" | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    // Nothing to type into until this opening's read arrives: it would overwrite what was typed.
    setStatus(null); setLoaded(null);
    spaceInstructions(space.id).then((value) => { if (live) { setLoaded(value); setText(value.text); } })
      .catch((err: unknown) => { if (live) setStatus(errorKey(err)); });
    return () => { live = false; };
  }, [open, space.id]);
  const save = async () => {
    if (!bootstrap || !loaded || busy) return;
    setBusy(true); setStatus(null);
    try {
      const next = await saveSpaceInstructions(space.id, text, loaded.rev, bootstrap, store.refreshBootstrap);
      setLoaded(next); setStatus("saved");
    } catch (err) { setStatus(errorKey(err)); } finally { setBusy(false); }
  };
  const changed = loaded !== null && text !== loaded.text;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="sm" className={small}><FilePenLine aria-hidden="true" className="size-3.5" strokeWidth={1.75} />{t("spaces.instructions")}</Button>
    </PopoverTrigger>
    <PopoverContent align="start" className="w-[min(26rem,calc(100vw-2rem))] rounded-xl p-3 text-[13px]">
      <div className="flex flex-col gap-2.5">
        <label htmlFor="space-instructions" className="font-medium">{t("spaces.instructionsLabel", { title: space.title })}</label>
        <Textarea id="space-instructions" value={text} disabled={loaded === null} readOnly={busy} rows={10} placeholder={t("spaces.instructionsPlaceholder")}
          onChange={(e) => { setText(e.target.value); setStatus(null); }} className="max-h-[50vh] min-h-40 text-[16px] leading-relaxed md:text-[13px]" />
        <p className="m-0 text-[12px] leading-relaxed text-muted-foreground">{t("spaces.instructionsNote")}</p>
        {status && <p role={status === "saved" ? "status" : "alert"} className={cn("m-0 text-[12px]", status === "saved" ? "text-muted-foreground" : "text-destructive")}>
          {status === "saved" ? t("spaces.saved") : t(`spaces.error.${status}`)}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-8 rounded-lg text-[12px]" onClick={() => setOpen(false)}>{t("spaces.close")}</Button>
          <Button type="button" size="sm" className="h-8 rounded-lg text-[12px]" disabled={busy || !changed} onClick={() => void save()}>{t("spaces.save")}</Button>
        </div>
      </div>
    </PopoverContent>
  </Popover>;
}

function Rename({ store, space }: { store: WebStore; space: WebSession }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(space.title);
  const [error, setError] = useState<SpaceErrorKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bootstrap || !title.trim()) return;
    setError(null);
    try { await updateSpace(space.id, { title: title.trim() }, bootstrap, store.refreshBootstrap); setOpen(false); }
    catch (err) { setError(errorKey(err)); }
  };
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) { setTitle(space.title); setError(null); } }}>
    <Tip label={t("spaces.rename")}><span className="inline-flex"><PopoverTrigger asChild>
      <Button variant="ghost" size="icon" aria-label={t("spaces.rename")} className={iconOnly}><PencilLine strokeWidth={1.75} /></Button>
    </PopoverTrigger></span></Tip>
    <PopoverContent align="start" className="w-64 rounded-xl p-3 text-[13px]">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2.5">
        <label htmlFor="space-rename" className="font-medium">{t("spaces.nameLabel")}</label>
        <Input id="space-rename" autoFocus value={title} maxLength={MAX_SPACE_TITLE_CHARS} onChange={(e) => setTitle(e.target.value)} className="h-9 text-[16px] md:text-[13px]" />
        {error && <p role="alert" className="m-0 text-[12px] text-destructive">{t(`spaces.error.${error}`)}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className="h-8 rounded-lg text-[12px]" onClick={() => setOpen(false)}>{t("spaces.cancel")}</Button>
          <Button type="submit" size="sm" className="h-8 rounded-lg text-[12px]" disabled={!title.trim() || title.trim() === space.title}>{t("spaces.save")}</Button>
        </div>
      </form>
    </PopoverContent>
  </Popover>;
}

function PinToggle({ store, space }: { store: WebStore; space: WebSession }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (!bootstrap || busy) return;
    setBusy(true);
    try { await updateSpace(space.id, { pinned: !space.pinned }, bootstrap, store.refreshBootstrap); }
    catch { /* The catalog still shows the old state; the owner can try again. */ }
    finally { setBusy(false); }
  };
  const label = space.pinned ? t("spaces.unpin") : t("spaces.pin");
  return <Tip label={label}><Button variant="ghost" size="icon" className={iconOnly} aria-label={label} aria-pressed={!!space.pinned} disabled={busy} onClick={() => void toggle()}>
    {space.pinned ? <PinOff strokeWidth={1.75} /> : <Pin strokeWidth={1.75} />}</Button></Tip>;
}
