import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { Cpu, Ellipsis, FilePenLine, PencilLine, Plus, SmilePlus, Trash2 } from "lucide-react";
import type { WebModelView, WebSession } from "../../src/web/protocol.js";
import { isSpaceEmoji, MAX_SPACE_TITLE_CHARS, SPACE_ICON_NAMES } from "../../src/spaces/limits.js";
import { formatNumber } from "./i18n/format.js";
import { ApiError, createSpace, deleteSpace, saveSpaceInstructions, spaceInstructions, updateSpace } from "./api.js";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { useAgentName } from "./agent-name.js";
import { chunk } from "./chunk.js";
import { ChunkBoundary } from "./chunk-boundary.js";
import { useTranslation } from "./i18n/index.js";
import { StatusMark } from "./status-mark.js";
import { lazyView } from "./lazy-view.js";
import { useResource } from "./study-data.js";
import { modelLabel } from "./tasks.js";
import { SpaceIcon } from "./space-icon.js";
import { PHONE_QUERY, useMediaQuery } from "./layers.js";
import type { WebState, WebStore } from "./use-web.js";
import { useWebSelector } from "./use-web.js";
import { cn } from "@/lib/utils";

const row = "relative h-8 w-full justify-start gap-2.5 rounded-lg px-3 text-ui font-normal text-muted-foreground hover:bg-hover hover:text-foreground aria-[current=page]:bg-transparent aria-[current=page]:font-medium aria-[current=page]:text-foreground max-phone:h-10 max-phone:text-body select-none [-webkit-touch-callout:none]";
const formButton = "text-meta";
const loadSpaceModel = chunk(() => import("./space-model.js"));
const SpaceModel = lazyView(loadSpaceModel, (m) => m.SpaceModel);

// i18n-dynamic: common:spaces.error.*
const SPACE_ERRORS = ["space_title_invalid", "space_icon_invalid", "space_limit", "space_changed", "space_instructions_too_large"] as const;

type SpaceErrorKey = (typeof SPACE_ERRORS)[number] | "other";

/** Whether a question on this conversation's page waits for the owner. */
export const asksOwner = (id: string) => (s: WebState): boolean => Object.values(s.decisions).some((d) => d.sessionId === id && d.state === "open");

/** A project says it is one, and that it waits, to a screen reader; any other row is its name. */
export function spaceLabel(t: TFunction<"common">, space: WebSession, asks: boolean): string | undefined {
  return space.project ? asks ? t("spaces.projectAsks", { title: space.title }) : t("spaces.projectNamed", { title: space.title }) : undefined;
}

/** Kept in state as a key, worded at render (a language switch rewords it). */
function errorKey(err: unknown): SpaceErrorKey {
  return SPACE_ERRORS.find((known) => err instanceof ApiError && err.code === known) ?? "other";
}

/**
 * The sidebar's spaces, each always there: its icon and name, one click to
 * its conversation. Right-click (a long press on a phone), or the row's ⋯
 * button, for its instructions, model, name, icon, or deleting it.
 */
export function SpacesSection({ store, sessions, current, pill, onOpen }: {
  store: WebStore; sessions: WebSession[]; /** The space on screen, if one is. */ current: string | undefined;
  /** The sidebar's one highlight (`layoutId`), which the places above share. */ pill: string;
  /** Show this conversation. */ onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const spaces = sessions.filter((s) => s.kind === "space");
  return <section aria-labelledby="spaces-heading" className="isolate mt-5 flex flex-col gap-0.5">
    <div className="mb-1 flex items-center justify-between gap-2 px-0.5">
      <p id="spaces-heading" className="eyebrow">{t("spaces.heading")}</p>
      <NewSpace store={store} onCreated={onOpen} />
    </div>
    {spaces.length > 0
      ? <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {spaces.map((s) => <li key={s.id}><SpaceRow store={store} space={s} current={s.id === current} pill={pill} onOpen={onOpen} /></li>)}
      </ul>
      : <p className="m-0 px-0.5 text-meta leading-relaxed text-muted-foreground">{t("spaces.empty")}</p>}
  </section>;
}

type Editing = "instructions" | "model" | "rename" | "icon";

function SpaceRow({ store, space, current, pill, onOpen }: { store: WebStore; space: WebSession; current: boolean; pill: string; onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState(false);
  // A menu choice opens a form: the menu must not hand focus back to the row on its way out.
  const chose = useRef(false);
  const choose = (next: Editing | "delete") => { chose.current = true; if (next === "delete") setDeleting(true); else setEditing(next); };
  const keepFocus = (event: Event) => { if (chose.current) { event.preventDefault(); chose.current = false; } };
  // Read when a menu opens, so the menu names the model and its list opens filled.
  const [menuOpen, setMenuOpen] = useState(false);
  const revision = useWebSelector(store, (s) => s.revision);
  const asks = useWebSelector(store, asksOwner(space.id));
  const [model, refetchModel] = useResource<WebModelView>(menuOpen || editing === "model" ? `/models?session=${encodeURIComponent(space.id)}` : null, revision);
  const onMenu = (open: boolean) => { setMenuOpen(open); if (open) loadSpaceModel.once().catch(() => {}); };
  const items: MenuItem[] = [
    { key: "instructions", label: t("spaces.instructions"), icon: <FilePenLine strokeWidth={1.75} /> },
    { key: "model", label: t("spaces.model"), icon: <Cpu strokeWidth={1.75} />, value: model.state === "ready" ? modelLabel(model.value.model.id) : undefined },
    { key: "rename", label: t("spaces.rename"), icon: <PencilLine strokeWidth={1.75} /> },
    { key: "icon", label: t("spaces.changeIcon"), icon: <SmilePlus strokeWidth={1.75} /> },
    { key: "delete", label: t("spaces.delete"), icon: <Trash2 strokeWidth={1.75} /> },
  ];
  const close = () => setEditing(null);
  // Beside the sidebar where there is room; below the row in the phone's drawer.
  const phone = useMediaQuery(PHONE_QUERY);
  return <>
    <Popover open={editing !== null} onOpenChange={(next) => { if (!next) close(); }}>
      <ContextMenu onOpenChange={onMenu}>
        <PopoverAnchor asChild>
          <div className="group/space relative">
            <ContextMenuTrigger asChild>
              <Button variant="ghost" data-press="row" className={cn(row, asks && current ? "pr-14 max-phone:pr-9" : "pr-9")} aria-current={current ? "page" : undefined} aria-label={spaceLabel(t, space, asks)} onClick={() => onOpen(space.id)}>
                {current && <SelectionPill layoutId={pill} selected={space.id} radius={12} className="bg-selected" />}
                <span className={selectionContent}><SpaceIcon icon={space.icon} /></span><span className={cn("truncate", selectionContent)} title={space.title}>{space.title}</span>
              </Button>
            </ContextMenuTrigger>
            {/* At the row's end, where the row's button takes its place while that shows; beside it on the row on screen, which always shows it. */}
            {asks && <span data-testid="space-asks" className={cn("pointer-events-none absolute top-1/2 right-2 z-[2] -translate-y-1/2",
              current ? "right-8 max-phone:right-2" : "fade-100 transition-[--fade] group-hover/space:fade-0 group-has-[[aria-haspopup]:focus-visible]/space:fade-0 group-has-[[aria-haspopup][data-state=open]]/space:fade-0 max-phone:fade-100!")}><StatusMark status="needsYou" /></span>}
            <DropdownMenu modal={false} onOpenChange={onMenu}>
              <DropdownMenuTrigger asChild>
                <Button variant="quiet" size="icon" aria-label={t("spaces.actions", { title: space.title })}
                  className={cn("absolute top-1/2 right-1 z-[2] size-6 -translate-y-1/2 rounded-md fade-0 transition-[--fade,color,background-color,scale] focus-visible:fade-100 group-hover/space:fade-100 data-[state=open]:fade-100 max-phone:hidden [&_svg:not([class*='size-'])]:size-3.5", current && "fade-100")}>
                  <Ellipsis strokeWidth={1.75} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56 rounded-xl p-1" onCloseAutoFocus={keepFocus}>
                {items.map((item) => <MenuEntry key={item.key} item={item} Item={DropdownMenuItem} Separator={DropdownMenuSeparator} onChoose={choose} />)}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </PopoverAnchor>
        <ContextMenuContent className="w-56" onCloseAutoFocus={keepFocus}>
          {items.map((item) => <MenuEntry key={item.key} item={item} Item={ContextMenuItem} Separator={ContextMenuSeparator} onChoose={choose} />)}
        </ContextMenuContent>
      </ContextMenu>
      <PopoverContent align="start" side={phone ? "bottom" : "right"} collisionPadding={12}
        className={cn("rounded-xl p-3 text-ui", editing === "instructions" ? "w-[min(26rem,calc(100vw-2rem))]" : editing === "model" ? "w-[min(19rem,calc(100vw-2rem))] p-1.5" : "w-[17rem]")}>
        {editing === "instructions" && <Instructions store={store} space={space} onDone={close} />}
        {editing === "model" && <ChunkBoundary what={t("spaces.model")}><SpaceModel store={store} space={space} resource={model} refetch={refetchModel} onDone={close} /></ChunkBoundary>}
        {editing === "rename" && <Rename store={store} space={space} onDone={close} />}
        {editing === "icon" && <ChangeIcon store={store} space={space} onDone={close} />}
      </PopoverContent>
    </Popover>
    <DeleteSpace store={store} space={space} open={deleting} onOpenChange={setDeleting} />
  </>;
}

/** `value`: what it is set to now, quiet at the row's end. */
interface MenuItem { key: Editing | "delete"; label: string; icon: ReactNode; value?: string }

function MenuEntry({ item, Item, Separator, onChoose }: {
  item: MenuItem;
  Item: typeof ContextMenuItem | typeof DropdownMenuItem; Separator: typeof ContextMenuSeparator | typeof DropdownMenuSeparator;
  onChoose: (key: Editing | "delete") => void;
}) {
  const entry = <Item variant={item.key === "delete" ? "destructive" : "default"} onSelect={() => onChoose(item.key)}>{item.icon}{item.label}
    {item.value !== undefined && <span className="ml-auto min-w-0 truncate pl-2 text-meta text-muted-foreground">{item.value}</span>}</Item>;
  return item.key === "delete" ? <><Separator />{entry}</> : entry;
}

// i18n-dynamic: common:spaces.icons.*
/** A grid of line icons, the default first, and a field for an emoji instead. `value` null: the default icon. `onInvalid`: the field holds something that is not one emoji. */
function IconPicker({ value, onChange, onInvalid }: { value: string | null; onChange: (icon: string | null) => void; onInvalid: (invalid: boolean) => void }) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState(isSpaceEmoji(value) ? value : "");
  const pick = (icon: string | null) => { setTyped(""); onInvalid(false); onChange(icon); };
  return <div className="flex flex-col gap-2">
    <div role="radiogroup" aria-label={t("spaces.iconLabel")} className="grid grid-cols-8 gap-0.5">
      <IconChoice label={t("spaces.iconDefault")} selected={value === null} onSelect={() => pick(null)}><SpaceIcon /></IconChoice>
      {SPACE_ICON_NAMES.map((name) => <IconChoice key={name} label={t(`spaces.icons.${name}`)} selected={value === name} onSelect={() => pick(name)}><SpaceIcon icon={name} /></IconChoice>)}
    </div>
    <Input aria-label={t("spaces.iconTyped")} placeholder={t("spaces.iconTyped")} value={typed} maxLength={32}
      onChange={(e) => { const next = e.target.value.trim(); setTyped(e.target.value); onInvalid(next !== "" && !isSpaceEmoji(next)); if (isSpaceEmoji(next)) onChange(next); }}
      aria-invalid={typed.trim() !== "" && !isSpaceEmoji(typed.trim())} className="h-8 text-title md:text-ui" />
  </div>;
}

function IconChoice({ label, selected, onSelect, children }: { label: string; selected: boolean; onSelect: () => void; children: ReactNode }) {
  return <button type="button" role="radio" aria-checked={selected} aria-label={label} onClick={onSelect}
    className={cn("flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-hidden hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-phone:size-8", selected && "bg-selected text-foreground hover:bg-selected")}>{children}</button>;
}

function NewSpace({ store, onCreated }: { store: WebStore; onCreated: (id: string) => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [icon, setIcon] = useState<string | null>(null);
  const [iconInvalid, setIconInvalid] = useState(false);
  const [project, setProject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SpaceErrorKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bootstrap || busy || !title.trim() || iconInvalid) return;
    setBusy(true); setError(null);
    try {
      const { id } = await createSpace(title.trim(), icon, project, bootstrap, store.refreshBootstrap);
      setOpen(false); setTitle(""); setIcon(null); setIconInvalid(false); setProject(false);
      // The new space is in the next catalog; until it arrives the picker keeps the current one.
      await store.refreshBootstrap().catch(() => undefined);
      onCreated(id);
    } catch (err) { setError(errorKey(err)); } finally { setBusy(false); }
  };
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setError(null); }}>
    <Tip label={t("spaces.new")}><span className="inline-flex"><PopoverTrigger asChild>
      <Button variant="quiet" size="icon-xs" aria-label={t("spaces.new")} disabled={!bootstrap?.ownerId}
        className="max-phone:size-9"><Plus strokeWidth={1.75} /></Button>
    </PopoverTrigger></span></Tip>
    <PopoverContent align="end" collisionPadding={12} className="w-[17rem] rounded-xl p-3 text-ui">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2.5">
        <label htmlFor="space-title" className="font-medium">{t("spaces.nameLabel")}</label>
        <Input id="space-title" autoFocus value={title} maxLength={MAX_SPACE_TITLE_CHARS} placeholder={t("spaces.namePlaceholder")}
          onChange={(e) => setTitle(e.target.value)} className="h-9 text-title md:text-ui" />
        <p className="m-0 font-medium">{t("spaces.iconLabel")}</p>
        <IconPicker value={icon} onChange={setIcon} onInvalid={setIconInvalid} />
        <label className="flex items-center gap-2 font-medium"><Switch size="sm" checked={project} onCheckedChange={setProject} />{t("spaces.project")}</label>
        <p className="m-0 text-meta leading-relaxed text-muted-foreground">{project ? t("spaces.projectNote") : t("spaces.newNote")}</p>
        {error && <p role="alert" className="m-0 text-meta text-destructive">{t(`spaces.error.${error}`)}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" className={formButton} onClick={() => setOpen(false)}>{t("spaces.cancel")}</Button>
          <Button type="submit" size="sm" className={formButton} disabled={busy || !title.trim() || iconInvalid}>{t("spaces.create")}</Button>
        </div>
      </form>
    </PopoverContent>
  </Popover>;
}

/** The space's instructions. A save keeps its conversation; its next turn runs on the new ones. */
function Instructions({ store, space, onDone }: { store: WebStore; space: WebSession; onDone: () => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [loaded, setLoaded] = useState<{ text: string; rev: string } | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<SpaceErrorKey | "saved" | null>(null);
  useEffect(() => {
    let live = true;
    // Nothing to type into until the read arrives: it would overwrite what was typed.
    spaceInstructions(space.id).then((value) => { if (live) { setLoaded(value); setText(value.text); } })
      .catch((err: unknown) => { if (live) setStatus(errorKey(err)); });
    return () => { live = false; };
  }, [space.id]);
  const save = async () => {
    if (!bootstrap || !loaded || busy) return;
    setBusy(true); setStatus(null);
    try {
      const next = await saveSpaceInstructions(space.id, text, loaded.rev, bootstrap, store.refreshBootstrap);
      setLoaded(next); setStatus("saved");
    } catch (err) { setStatus(errorKey(err)); } finally { setBusy(false); }
  };
  const changed = loaded !== null && text !== loaded.text;
  return <div className="flex flex-col gap-2.5">
    <label htmlFor="space-instructions" className="font-medium">{t("spaces.instructionsLabel", { title: space.title })}</label>
    <Textarea id="space-instructions" autoFocus value={text} disabled={loaded === null} readOnly={busy} rows={10} placeholder={t("spaces.instructionsPlaceholder")}
      onChange={(e) => { setText(e.target.value); setStatus(null); }} className="max-h-[50vh] min-h-40 text-title leading-relaxed md:text-ui" />
    <p className="m-0 text-meta leading-relaxed text-muted-foreground">{t("spaces.instructionsNote")}</p>
    {status && <p role={status === "saved" ? "status" : "alert"} className={cn("m-0 text-meta", status === "saved" ? "text-muted-foreground" : "text-destructive")}>
      {status === "saved" ? t("spaces.saved") : t(`spaces.error.${status}`)}</p>}
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" className={formButton} onClick={onDone}>{t("spaces.close")}</Button>
      <Button type="button" size="sm" className={formButton} disabled={busy || !changed} onClick={() => void save()}>{t("spaces.save")}</Button>
    </div>
  </div>;
}

function Rename({ store, space, onDone }: { store: WebStore; space: WebSession; onDone: () => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [title, setTitle] = useState(space.title);
  const [error, setError] = useState<SpaceErrorKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bootstrap || !title.trim()) return;
    setError(null);
    try { await updateSpace(space.id, { title: title.trim() }, bootstrap, store.refreshBootstrap); onDone(); }
    catch (err) { setError(errorKey(err)); }
  };
  return <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2.5">
    <label htmlFor="space-rename" className="font-medium">{t("spaces.nameLabel")}</label>
    <Input id="space-rename" autoFocus value={title} maxLength={MAX_SPACE_TITLE_CHARS} onChange={(e) => setTitle(e.target.value)} className="h-9 text-title md:text-ui" />
    {error && <p role="alert" className="m-0 text-meta text-destructive">{t(`spaces.error.${error}`)}</p>}
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" className={formButton} onClick={onDone}>{t("spaces.cancel")}</Button>
      <Button type="submit" size="sm" className={formButton} disabled={!title.trim() || title.trim() === space.title}>{t("spaces.save")}</Button>
    </div>
  </form>;
}

function ChangeIcon({ store, space, onDone }: { store: WebStore; space: WebSession; onDone: () => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [icon, setIcon] = useState<string | null>(space.icon ?? null);
  const [iconInvalid, setIconInvalid] = useState(false);
  const [error, setError] = useState<SpaceErrorKey | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bootstrap || iconInvalid) return;
    setError(null);
    try { await updateSpace(space.id, { icon }, bootstrap, store.refreshBootstrap); onDone(); }
    catch (err) { setError(errorKey(err)); }
  };
  return <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2.5">
    <p className="m-0 font-medium">{t("spaces.iconFor", { title: space.title })}</p>
    <IconPicker value={icon} onChange={setIcon} onInvalid={setIconInvalid} />
    {error && <p role="alert" className="m-0 text-meta text-destructive">{t(`spaces.error.${error}`)}</p>}
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" className={formButton} onClick={onDone}>{t("spaces.cancel")}</Button>
      <Button type="submit" size="sm" className={formButton} disabled={iconInvalid || icon === (space.icon ?? null)}>{t("spaces.save")}</Button>
    </div>
  </form>;
}

function DeleteSpace({ store, space, open, onOpenChange }: { store: WebStore; space: WebSession; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const [busy, setBusy] = useState(false);
  const agent = useAgentName();
  /** A number: the tasks that keep it (409 space_has_tasks). */
  const [error, setError] = useState<boolean | number>(false);
  // Refused for its tasks: asking again is pointless until the task list has changed.
  const tasksRevision = useWebSelector(store, (s) => s.subsessionRevision);
  const [refusedAt, setRefusedAt] = useState<number>();
  const held = typeof error === "number" && refusedAt === tasksRevision;
  const confirm = async () => {
    if (!bootstrap || busy) return;
    setBusy(true); setError(false);
    try { await deleteSpace(space.id, bootstrap, store.refreshBootstrap); onOpenChange(false); }
    catch (err) {
      const count = err instanceof ApiError && err.code === "space_has_tasks" ? Number(err.detail.open) + Number(err.detail.needsOwner) : NaN;
      setError(Number.isFinite(count) && count > 0 ? count : true);
      setRefusedAt(tasksRevision);
    } finally { setBusy(false); }
  };
  return <AlertDialog open={open} busy={busy} onOpenChange={(next) => { if (!busy) { onOpenChange(next); setError(false); } }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("spaces.deleteTitle", { title: space.title })}</AlertDialogTitle>
        <AlertDialogDescription>{t("spaces.deleteBody")}{space.project && <> {t("spaces.deleteProjectFiles")}</>}</AlertDialogDescription>
      </AlertDialogHeader>
      {error !== false && <p role="alert" className="m-0 text-ui text-destructive">{typeof error === "number" ? t("spaces.deleteHasTasks", { count: error, n: formatNumber(error), agent }) : t("spaces.deleteFailed")}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel>{t("spaces.cancel")}</AlertDialogCancel>
        <AlertDialogAction disabled={busy || held} onClick={() => void confirm()} className="bg-destructive text-primary-foreground hover:bg-destructive/90">{t("spaces.deleteConfirm")}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
