import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { Archive, ChevronLeft, ChevronRight, Clock, FileText, Folder, FolderTree, Lock, MessageCircle, NotebookText, Search, ShieldCheck, TriangleAlert, X } from "lucide-react";
import type { WebMemoryCategory, WebMemoryChecks, WebMemoryFile, WebMemoryFileCard, WebMemoryFileMarks, WebMemoryFolderPage, WebMemoryGroup, WebMemoryLoop,
  WebMemoryMarks, WebMemoryOverview, WebMemoryPerson, WebMemorySearch, WebMemoryTree, WebPersonaList, WebPersonaName } from "../../src/web/protocol.js";
import { Input } from "@/components/ui/input";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { MemoryText, type MemoryLineMark } from "./markdown.js";
import { formatWhen, memoryFileHash, memoryPathFromFocus, useResource } from "./study-data.js";
import { formatDate, formatList, formatNumber } from "./i18n/format.js";
import { useTranslation } from "./i18n/index.js";
import { Empty, gutter, iconButton, meta, MetaLine, row, rowHover, SectionHeading, Status, type Mutator } from "./study-ui.js";
import { besideGrid, besideList, chip, chipTint, CoreSelf, CoreSelfSide, Face, isPersonaFile, PersonaFileView, reader, readerText, rowButton, rowList, sideRow, textLink } from "./study-persona.js";

// i18n-dynamic: study:memory.section.*
// i18n-dynamic: study:memory.channel.*
// i18n-dynamic: study:memory.lens.*
// i18n-dynamic: study:memory.status.*
// i18n-dynamic: study:memory.origin.*
// i18n-dynamic: study:memory.verdict.*

/** The Study's Memory page: `docs/web-ui.md`, "Memory". */

type Section = "you" | "people" | "groups" | "topics" | "folders" | "journals" | "other" | "tree";
type View = { kind: "home" } | { kind: "section"; section: Section } | { kind: "folder"; path: string; section: Section } | { kind: "tree" } | { kind: "checks" };
const SECTION_KEYS = {
  you: "memory.section.you", people: "memory.section.people", groups: "memory.section.groups", topics: "memory.section.topics",
  folders: "memory.section.folders", journals: "memory.section.journals", other: "memory.section.other", tree: "memory.section.tree",
} as const satisfies Record<Section, string>;
const SECTION_OF: Record<WebMemoryCategory, Section> = {
  you: "you", person: "people", group: "groups", topic: "topics", folder: "folders", journal: "journals", archive: "other", other: "other",
};
/** How many of a section the page shows before **All**: even numbers, so two columns end level. */
const FIRST = { people: 6, groups: 6, topics: 8, folders: 8 } as const;
/** The space under a section, as on every Study page. */
const sectionGap = "mb-[22px]";
/** The line under a row's name: what it is, in the page's reading size. */
const caption = "mt-0.5 block text-[13px] leading-[19px] text-muted-foreground";

const lower = (s: string) => s.toLowerCase();
const basename = (path: string) => path.split("/").at(-1) ?? path;
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** For search results and older daemons' files. */
function sectionOf(path: string, overview: WebMemoryOverview | undefined): Section {
  if (!overview) return "other";
  if (path === overview.you.core?.path || path === overview.you.person?.path) return "you";
  const parts = path.split("/");
  const [top] = parts;
  if (top !== undefined && parts.length >= 3 && lower(top) === "groups") return "groups";
  if (overview.people.some((p) => p.path === path)) return "people";
  const dirs = parts.slice(0, -1).map(lower);
  if (dirs.includes("journal")) return "journals";
  if (dirs.includes("archive")) return "other";
  if (parts.length === 1) return overview.topics.some((t) => t.path === path) ? "topics" : "other";
  return overview.folders.some((f) => f.path === parts[0]) ? "folders" : "other";
}

function useShortWhen() {
  const { t } = useTranslation("study");
  return (ms: number) => {
    const date = new Date(ms); const now = new Date();
    if (date.toDateString() === now.toDateString()) return formatWhen(ms);
    if (new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString() === date.toDateString()) return t("memory.yesterday");
    return formatDate(date, { month: "numeric", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  };
}

/** Restored around a file, so Back lands where the owner was. */
function scrollPanel(element: HTMLElement | null): HTMLElement | null {
  return element?.closest<HTMLElement>('[role="tabpanel"]') ?? null;
}

/**
 * Every place is a hash, so Back and Forward walk it: `#study/memory/<file.md>`, `~people` (a section),
 * `~tree`, `~d<folder>/` (the trailing `/` keeps a folder named `x.md` a folder), `~long<n>` (a path too
 * long for a link), `~self~SOUL.md` (a persona file at the workspace root).
 */
type Place = View | { kind: "file"; path: string } | { kind: "self"; name: WebPersonaName };
const SECTION_ITEMS = ["people", "groups", "topics", "folders"] as const;
export function placeOf(focus: string | null): Place {
  const item = memoryPathFromFocus(focus);
  if (!item) return { kind: "home" };
  const self = /^~self~(.+)$/.exec(item)?.[1];
  if (self !== undefined && isPersonaFile(self)) return { kind: "self", name: self };
  if (item.startsWith("~d") && item.endsWith("/") && item.length > 3) return { kind: "folder", path: item.slice(2, -1), section: folderSection(item.slice(2, -1)) };
  if (/\.md$/i.test(item)) return { kind: "file", path: item };
  if (item === "~tree") return { kind: "tree" };
  if (item === "~checks") return { kind: "checks" };
  const long = /^~long(\d+)$/.exec(item);
  if (long) return longPlaces.get(Number(long[1])) ?? { kind: "home" };
  const section = SECTION_ITEMS.find((s) => item === `~${s}`);
  if (section) return { kind: "section", section };
  return { kind: "home" };
}
function folderSection(path: string): Section {
  if (/^groups\//i.test(path)) return "groups";
  return path.split("/").some((part) => lower(part) === "journal") ? "journals" : "folders";
}
/** Files and folders whose paths are too long for a link, by number: their places are `~long<n>` (this tab only). */
const longPlaces = new Map<number, Place>();
function longHash(place: Place & { path: string }): string {
  let n = [...longPlaces].find(([, p]) => p.kind === place.kind && "path" in p && p.path === place.path)?.[0];
  if (n === undefined) { n = longPlaces.size + 1; longPlaces.set(n, place); }
  return `#study/memory/~long${n}`;
}
export function placeHash(place: Place): string {
  if (place.kind === "file") {
    const hash = memoryFileHash(place.path);
    if (hash !== "#study/memory" || /^private(?:\/|$)/i.test(place.path)) return hash;
    return longHash(place);
  }
  if (place.kind === "home") return "#study/memory";
  if (place.kind === "self") return `#study/memory/~self~${place.name}`;
  const item = place.kind === "tree" ? "~tree" : place.kind === "checks" ? "~checks" : place.kind === "section" ? `~${place.section}` : `~d${place.path}/`;
  let encoded: string;
  try { encoded = encodeURIComponent(item); } catch { return place.kind === "folder" ? longHash(place) : "#study/memory"; }
  if (encoded.length <= 600) return `#study/memory/${encoded}`;
  return place.kind === "folder" ? longHash(place) : "#study/memory";
}
/** Where a place goes back to when there is no page behind it in this tab: its section, else home. */
function parentPlace(place: Place, section: Section): Place {
  if (place.kind === "self") return { kind: "home" };
  if (place.kind === "file") return section === "you" || section === "other" ? { kind: "home" } : section === "people" || section === "topics" ? { kind: "section", section } : { kind: "folder", path: parentOf(place.path), section };
  if (place.kind === "folder") {
    const up = parentOf(place.path);
    if (up && !/^groups$/i.test(up)) return { kind: "folder", path: up, section: place.section };
    return place.section === "folders" || place.section === "groups" ? { kind: "section", section: place.section } : { kind: "home" };
  }
  return { kind: "home" };
}
const USER_SCROLL = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
/** The hashes this tab went through on the page, so the back arrow can step back to the last one (in-page, never out of it). */
const trail: string[] = [];

/** `focus`: the place the hash names (`#study/memory/<…>`). */
export function Memory({ reload, focus, mutator }: { reload: number; focus: string | null; mutator: Mutator }) {
  const { t } = useTranslation(["study", "common"]);
  const [overview] = useResource<WebMemoryOverview>("/memory/overview", reload);
  // An older daemon has no persona route: the section is left out.
  const [persona, refetchPersona] = useResource<WebPersonaList>("/persona", reload);
  const value = overview.state === "ready" ? overview.value : undefined;
  const place = placeOf(focus);
  const key = placeHash(place);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const anchor = useRef<HTMLDivElement>(null);
  const saved = useRef<Map<string, number>>(new Map());
  const here = useRef(key);
  // Leaving a place keeps its scroll; arriving at one restores it once its content is tall enough (a folder loads
  // after it mounts), else opens at the top. The trail remembers where the page came from.
  useLayoutEffect(() => {
    const panel = scrollPanel(anchor.current);
    if (here.current !== key) {
      if (trail.at(-1) !== here.current) trail.push(here.current);
      if (trail.at(-2) === key) trail.splice(-2);
      here.current = key;
    }
    if (!panel) return;
    const target = saved.current.get(key) ?? 0;
    panel.scrollTop = target;
    if (target === 0) return;
    // Content can arrive late (a busy server retries), so keep trying until it is tall enough, for up to 15 s, unless
    // the owner scrolls first.
    const until = Date.now() + 15_000; let id = 0;
    const stop = () => { cancelAnimationFrame(id); for (const type of USER_SCROLL) panel.removeEventListener(type, stop); };
    const settle = () => {
      if (panel.scrollTop >= target - 1 || Date.now() > until) { stop(); return; }
      panel.scrollTop = target;
      id = requestAnimationFrame(settle);
    };
    for (const type of USER_SCROLL) panel.addEventListener(type, stop, { passive: true });
    id = requestAnimationFrame(settle);
    return stop;
  }, [key]);
  useEffect(() => {
    const panel = scrollPanel(anchor.current);
    if (!panel) return;
    const keep = () => { saved.current.set(here.current, panel.scrollTop); };
    panel.addEventListener("scroll", keep, { passive: true });
    return () => panel.removeEventListener("scroll", keep);
  }, []);
  // The trail is this visit's: a link into Memory from elsewhere later starts a new one.
  useEffect(() => () => { trail.length = 0; }, []);
  const to = (next: Place) => { window.location.hash = placeHash(next); };
  const open = (path: string) => to({ kind: "file", path });
  const go = (next: View) => to(next);
  /** The back arrow: the place the page came from, else this place's section. */
  const back = (section: Section) => {
    const previous = trail.at(-1);
    if (previous && previous !== key) { window.location.hash = previous; return; }
    to(parentPlace(place, section));
  };
  const submit = (event: FormEvent) => { event.preventDefault(); setQuery(draft.trim()); };
  const clear = () => { setDraft(""); setQuery(""); };

  if (place.kind === "self") return <div ref={anchor}>
    <Crumbs items={[{ label: t("memory.home"), onClick: () => go({ kind: "home" }) }, { label: t("memory.self.title"), onClick: () => go({ kind: "home" }) }, { label: place.name, mono: true }]}
      onBack={() => back("you")} />
    <div className={besideGrid}>
      <aside className={besideList} data-memory-side>{persona.state === "ready" && <CoreSelfSide list={persona.value} current={place.name} onOpen={(name) => to({ kind: "self", name })} />}</aside>
      <PersonaFileView name={place.name} persona={persona} refetch={refetchPersona} mutator={mutator} />
    </div>
  </div>;
  if (value?.missing) return <Empty icon={<FileText strokeWidth={1.75} />}>{t("memory.missing")}</Empty>;
  if (place.kind === "file") return <div ref={anchor}><Reader path={place.path} reload={reload} overview={value} onOpen={open} onBack={back}
    onSection={(section) => go(section === "people" || section === "topics" || section === "folders" || section === "groups" ? { kind: "section", section } : { kind: "home" })} /></div>;
  const view: View = place;
  return <div ref={anchor} className="min-w-0" data-memory-view={view.kind}>
    {view.kind === "home" ? <>
      <form onSubmit={submit} role="search" className={cn(gutter, "mb-4")}>
        <label htmlFor="memory-search" className="sr-only">{t("memory.search")}</label>
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <Input id="memory-search" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t("memory.searchHint")} maxLength={200} enterKeyHint="search" autoComplete="off" spellCheck={false}
            onKeyDown={(e) => { if (e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229 || (!draft && !query)) return; e.preventDefault(); clear(); }}
            className="h-9 rounded-lg bg-card pr-9 pl-8 text-[14px] shadow-none md:text-[14px] pointer-coarse:h-10" />
          {query && <Tip label={t("memory.clearSearch")}>
            <button type="button" data-press="icon" aria-label={t("memory.clearSearch")} onClick={clear} className={cn(iconButton, "absolute right-1 pointer-coarse:right-0.5")}><X className="size-4" strokeWidth={1.75} aria-hidden="true" /></button>
          </Tip>}
        </div>
      </form>
      {query ? <SearchResults query={query} reload={reload} overview={value} onOpen={open} /> : <>
        {value?.loop && <LoopLine loop={value.loop} onFindings={() => go({ kind: "checks" })} />}
        {persona.state === "ready" && <SelfSection list={persona.value} onOpen={(name) => to({ kind: "self", name })} />}
        <Status resource={overview}>{value && <Home overview={value} onOpen={open} onGo={go} />}</Status>
      </>}
    </> : <>
      <Crumbs items={[{ label: t("memory.home"), onClick: () => go({ kind: "home" }) },
        ...(view.kind === "folder" ? [{ label: t(SECTION_KEYS[view.section]), onClick: view.section === "folders" || view.section === "groups" ? () => go({ kind: "section", section: view.section }) : undefined }] : []),
        { label: viewLabel(view, value, t), mono: view.kind === "folder" }]}
        onBack={() => back(view.kind === "folder" ? view.section : "other")} />
      {view.kind === "section" && <Status resource={overview}>{value && <SectionAll section={view.section} overview={value} onOpen={open} onGo={go} />}</Status>}
      {view.kind === "folder" && <FolderView key={view.path} path={view.path} reload={reload} overview={value} onOpen={open} onFolder={(path) => go({ kind: "folder", path, section: view.section })} />}
      {view.kind === "tree" && <TreeView reload={reload} onOpen={open} />}
      {view.kind === "checks" && <ChecksView reload={reload} onOpen={(path, id) => { pendingCheck = id; open(path); }} />}
    </>}
  </div>;
}

/** Where a page other than home is, as its last crumb says it: its section, the tree, the checks, or the folder. */
function viewLabel(view: Exclude<View, { kind: "home" }>, overview: WebMemoryOverview | undefined, t: TFunction<"study">): string {
  switch (view.kind) {
    case "section": return t(SECTION_KEYS[view.section]);
    case "tree": return t("memory.section.tree");
    case "checks": return t("memory.loop.findings");
    case "folder": return folderLabel(view.path, overview);
  }
}

function folderLabel(path: string, overview: WebMemoryOverview | undefined): string {
  const group = /^groups\/([^/]+)$/i.exec(path);
  if (group) return overview?.groups.find((g) => g.dir === group[1])?.title ?? path;
  return `${path}/`;
}

/** Memory › Section › name, with a back arrow; the last item is where the page is. */
function Crumbs({ items, onBack }: { items: Array<{ label: string; onClick?: () => void; mono?: boolean }>; onBack: () => void }) {
  const { t } = useTranslation("study");
  return <nav aria-label={t("memory.home")} className={cn(gutter, "mb-3 flex min-h-7 min-w-0 items-center gap-1.5 text-[13px] leading-5 text-muted-foreground")}>
    <Tip label={t("memory.back")}>
      <button type="button" data-press="icon" onClick={onBack} aria-label={t("memory.back")} className={cn(iconButton, "-ml-1.5")}>
        <ChevronLeft className="size-4" strokeWidth={1.75} /></button>
    </Tip>
    {items.map((item, i) => <span key={i} className={cn("flex min-w-0 items-center gap-1.5", i === items.length - 1 && "min-w-0 shrink")}>
      {i > 0 && <ChevronRight className="size-3 shrink-0 opacity-70" aria-hidden="true" />}
      {item.onClick && i < items.length - 1
        ? <button type="button" onClick={item.onClick} title={item.label} className={cn("relative min-w-0 cursor-pointer truncate rounded outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2.5 pointer-coarse:after:-inset-x-1", item.mono && "font-mono text-[12px]")}>{item.label}</button>
        : <span aria-current={i === items.length - 1 ? "page" : undefined} className={cn("truncate", i === items.length - 1 && "text-foreground", item.mono && "font-mono text-[12px]")}>{item.label}</span>}
    </span>)}
  </nav>;
}

/** A section's heading: its name, how many it holds, a note on what it is, and the way to all of it at the line's end. */
function Heading({ title, count, note, onAll, allLabel }: { title: string; count?: number; note?: string; onAll?: () => void; allLabel?: string }) {
  const { t } = useTranslation("study");
  return <SectionHeading {...(count !== undefined ? { count } : {})} note={<>
    {note && <span className="min-w-0 shrink-[100] truncate">{note}</span>}
    {onAll && <button type="button" onClick={onAll} aria-label={t("memory.allOf", { section: title })} className={cn(textLink, "ml-auto")}>{allLabel ?? t("memory.all")}<ChevronRight className="size-3" aria-hidden="true" /></button>}
  </>}>{title}</SectionHeading>;
}

/** Core self, above the rest of memory: the persona files every conversation is built from. */
function SelfSection({ list, onOpen }: { list: WebPersonaList; onOpen: (name: WebPersonaName) => void }) {
  const { t } = useTranslation("study");
  const when = useShortWhen();
  return <section data-memory-section="self" className={sectionGap}>
    <Heading title={t("memory.self.title")} note={t("memory.self.note")} />
    <CoreSelf list={list} onOpen={onOpen} when={when} />
  </section>;
}

function Home({ overview, onOpen, onGo }: { overview: WebMemoryOverview; onOpen: (path: string) => void; onGo: (view: View) => void }) {
  const { t } = useTranslation("study");
  const when = useShortWhen();
  const o = overview;
  return <div data-memory-home>
    {o.truncated && <p className={cn(meta, gutter, sectionGap, "mt-0")}>{t("memory.partial")}</p>}
    {(o.you.core || o.you.person) && <section data-memory-section="you" className={sectionGap}>
      <Heading title={t("memory.section.you")} note={t("memory.sectionNote.you")} />
      <ul className={rowList}>
        {o.you.core && <CoreLead core={o.you.core} onOpen={onOpen} />}
        {o.you.person && <PersonRow person={o.you.person} own onOpen={onOpen} />}
      </ul>
    </section>}
    {o.people.length > 0 && <section data-memory-section="people" className={sectionGap}>
      <Heading title={t("memory.section.people")} count={o.people.length}
        onAll={o.people.length > FIRST.people ? () => onGo({ kind: "section", section: "people" }) : undefined} />
      <PeopleList people={o.people.slice(0, FIRST.people)} onOpen={onOpen} />
    </section>}
    {o.groups.length > 0 && <section data-memory-section="groups" className={sectionGap}>
      <Heading title={t("memory.section.groups")} count={o.groups.length} note={t("memory.sectionNote.groups")}
        onAll={o.groups.length > FIRST.groups ? () => onGo({ kind: "section", section: "groups" }) : undefined} />
      <GroupList groups={o.groups.slice(0, FIRST.groups)} onGo={onGo} when={when} />
    </section>}
    {o.topics.length > 0 && <section data-memory-section="topics" className={sectionGap}>
      <Heading title={t("memory.section.topics")} count={o.topics.length} note={t("memory.sectionNote.topics")}
        onAll={o.topics.length > FIRST.topics ? () => onGo({ kind: "section", section: "topics" }) : undefined} />
      <FileList files={o.topics.slice(0, FIRST.topics)} onOpen={onOpen} when={when} />
    </section>}
    {o.folders.length > 0 && <section data-memory-section="folders" className={sectionGap}>
      <Heading title={t("memory.section.folders")} count={o.folders.length} note={t("memory.sectionNote.folders")}
        onAll={o.folders.length > FIRST.folders ? () => onGo({ kind: "section", section: "folders" }) : undefined} />
      <FolderList folders={o.folders.slice(0, FIRST.folders)} onGo={onGo} when={when} />
    </section>}
    {o.journals.map((journal) => <section key={journal.path} data-memory-section="journals" className={sectionGap}>
      <Heading title={t("memory.section.journals")} allLabel={t("memory.journal.byMonth")}
        note={journal.latest ? t("memory.journal.summary", { count: journal.files, path: `${journal.path}/`, date: dateOf(journal.latest) }) : `${journal.path}/`}
        onAll={() => onGo({ kind: "folder", path: journal.path, section: "journals" })} />
      <div className={cn(gutter, "mt-1.5 flex flex-wrap items-center gap-1.5")}>
        {journal.recent.map((path) => <button key={path} type="button" data-press="control" onClick={() => onOpen(path)}
          className="h-7 cursor-pointer rounded-full bg-foreground/[0.05] px-2.5 text-[12.5px] outline-none transition-[background-color,scale] hover:bg-foreground/[0.09] focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9 pointer-coarse:px-3">{dayLabel(path)}</button>)}
        {journal.files > journal.recent.length && <button type="button" onClick={() => onGo({ kind: "folder", path: journal.path, section: "journals" })}
          className="h-7 cursor-pointer rounded-full px-1.5 text-[12px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9">{t("memory.journal.earlier", { count: journal.files - journal.recent.length })}</button>}
      </div>
    </section>)}
    <section data-memory-section="other" className={sectionGap}>
      <Heading title={t("memory.section.other")} note={t("memory.sectionNote.other")} />
      <ul className={rowList}>
        <Item face={<Face icon={FolderTree} />} name={<span className="font-medium">{t("memory.other.tree")}</span>} onClick={() => onGo({ kind: "tree" })}>
          <span className={cn(caption, "truncate")}>{o.other.folders.length ? formatList(o.other.folders.map((f) => `${f}/`)) : t("memory.other.treeNote")}</span>
          {o.other.files > 0 && <span className={cn(meta, "mt-0.5 block truncate")}>{t("memory.other.loose", { count: o.other.files })}</span>}
        </Item>
        {o.other.archived > 0 && <Item face={<Face icon={Archive} />} name={<span className="font-medium">{t("memory.other.archive")}</span>} onClick={() => onGo({ kind: "tree" })}>
          <span className={caption}>{t("memory.other.archived", { count: o.other.archived })}</span>
        </Item>}
      </ul>
    </section>
  </div>;
}

/** `journal/2026-12-14.md` → its date; else its name. */
function dateOf(path: string): string {
  return /^(\d{4}-\d{2}-\d{2})/.exec(basename(path))?.[1] ?? basename(path).replace(/\.md$/i, "");
}
/** A journal day as a chip: "12-14 Mon" (the weekday when the name is a date). */
function dayLabel(path: string): string {
  const date = /^(\d{4})-(\d{2})-(\d{2})/.exec(basename(path));
  if (!date) return basename(path).replace(/\.md$/i, "");
  const day = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
  return `${date[2]}-${date[3]} ${formatDate(day, { weekday: "short" })}`;
}

/** A markdown line as plain words: no list marker, a link by its text. */
function plainLine(line: string): string {
  return line.replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
}

/**
 * One item of a list: its face, then its name with the loop's marks and when it changed at the line's
 * end, then whatever stands under the name. The whole row opens it.
 */
function Item({ face, name, marks, when, current, onClick, children, ...hooks }: { face: ReactNode; name: ReactNode; marks?: WebMemoryMarks; when?: string; current?: boolean;
  onClick: () => void; children?: ReactNode } & { [hook: `data-${string}`]: string | undefined }) {
  return <li className="flex min-w-0">
    <button type="button" data-press="row" onClick={onClick} aria-current={current ? "true" : undefined} {...hooks} className={cn(rowButton, current && "bg-foreground/[0.06]")}>
      {face}
      <span className="min-w-0 flex-1">
        {/* A narrow row gives the name the line and puts the marks and the time under it, together. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="min-w-[min(100%,7rem)] flex-1 truncate text-[14px] leading-5">{name}</span>
          <span className="flex shrink-0 items-center gap-2 empty:hidden"><LoopMarks marks={marks} />{when !== undefined && <span className={cn(meta, "tabular-nums")}>{when}</span>}</span>
        </span>
        {children}
      </span>
    </button>
  </li>;
}

/** What a file or folder is for, as its frontmatter says; without one, that it has none: the agent cannot tell when to read it. */
function Description({ text }: { text?: string }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  if (text) return <span className={cn(caption, "line-clamp-2 [overflow-wrap:anywhere]")}>{text}</span>;
  return <span className="mt-0.5 block text-[12.5px] leading-[19px] text-warn" data-memory-no-description="">{t("memory.noDescription", { agent })}</span>;
}

/** The core memory, the section's lead: its first lines, and how much of its budget it uses. */
function CoreLead({ core, onOpen }: { core: NonNullable<WebMemoryOverview["you"]["core"]>; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  // Lines or size, whichever is nearer its budget (the prompt holds the core to both).
  const share = Math.min(1, Math.max(core.lines / Math.max(1, core.softLines), core.bytes / Math.max(1, core.softBytes)));
  const kb = (bytes: number) => formatNumber(bytes / 1024, { maximumFractionDigits: 1 });
  return <li className="flex min-w-0">
    <button type="button" data-press="row" onClick={() => onOpen(core.path)} data-memory-core className={rowButton}>
      <Face icon={NotebookText} className="bg-primary/[0.12] text-primary" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5"><span className="min-w-[min(100%,14rem)] flex-1 truncate text-[14px] leading-5 font-medium">{t("memory.you.title", { agent })}</span>
          <span className="flex shrink-0 items-center gap-2 empty:hidden"><LoopMarks marks={core.marks} /></span></span>
        {core.preview.length > 0 && <span className="mt-1 line-clamp-3 font-serif text-[15px] leading-[23px] text-foreground/85 [overflow-wrap:anywhere] [&:lang(zh)]:font-sans [&:lang(zh)]:text-[14px]">{core.preview.map(plainLine).join(" ")}</span>}
        <span className={cn(meta, "mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1")}>
          <span className="font-mono">{core.path}</span>
          <span className="tabular-nums">{t("memory.you.lines", { lines: core.lines, soft: core.softLines, size: kb(core.bytes), softSize: kb(core.softBytes) })}</span>
          <span role="meter" aria-label={t("memory.you.budget")} aria-valuemin={0} aria-valuemax={core.softLines} aria-valuenow={core.lines}
            className="block h-[3px] w-24 overflow-hidden rounded-full bg-foreground/[0.13]"><span className={cn("block h-full rounded-full", share >= 1 ? "bg-warn" : "bg-primary")} style={{ width: `${share * 100}%` }} /></span>
        </span>
        <span className={cn(meta, "mt-1 flex items-center gap-1")}><Lock className="size-3 shrink-0" aria-hidden="true" />{t("memory.you.private")}</span>
      </span>
    </button>
  </li>;
}

/** A person's clock where they are ("Tokyo 10:28"); null without a usable time zone. */
function localTime(person: WebMemoryPerson): string | null {
  if (person.timezoneInvalid || !person.timezone) return null;
  const city = person.timezone.split("/").at(-1)!.replace(/_/g, " ");
  try { return `${city} ${formatDate(new Date(), { hour: "numeric", minute: "2-digit", timeZone: person.timezone })}`; } catch { return null; }
}

/** The chat channels a person has a handle bound for, by name (never the handle). */
function useChannelNames() {
  const { t } = useTranslation("study");
  return (person: WebMemoryPerson) => person.channels.map((channel) => channel === "telegram" || channel === "imessage" ? t(`memory.channel.${channel}`) : channel);
}

/** In the reader: a person's clock as a chip, or that the time zone is wrong. */
function LocalTime({ person }: { person: WebMemoryPerson }) {
  const { t } = useTranslation("study");
  if (person.timezoneInvalid) return <span className={cn(chip, chipTint.check)}>{t("memory.person.badTimezone")}</span>;
  const time = localTime(person);
  return time ? <span className={cn(chip, chipTint.plain)}><Clock className="size-3" aria-hidden="true" />{time}</span> : null;
}

/** In the reader: the channels as chips. */
function Channels({ person }: { person: WebMemoryPerson }) {
  const { t } = useTranslation("study");
  const names = useChannelNames()(person);
  if (!names.length) return <span className={meta}>{t("memory.person.noChannels")}</span>;
  return <>{names.map((name) => <span key={name} className={cn(chip, chipTint.plain)}>{name}</span>)}</>;
}

function Avatar({ name, small }: { name: string; small?: boolean }) {
  return <span aria-hidden="true" className={cn("grid shrink-0 place-items-center rounded-full bg-foreground/[0.07] font-serif font-semibold text-foreground/80",
    small ? "size-6 text-[12px]" : "mt-0.5 size-9 text-[15px]")}>{Array.from(name)[0]?.toUpperCase()}</span>;
}

/** A person: who, what the record starts with, then where their clock stands and the chats they are bound on. */
function PersonRow({ person, own, onOpen }: { person: WebMemoryPerson; own?: boolean; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const channels = useChannelNames()(person);
  const time = localTime(person);
  const under = own ? t("memory.you.ownCard") : person.excerpt;
  return <Item data-memory-person={person.path} face={<Avatar name={person.name} />} marks={person.marks} onClick={() => onOpen(person.path)}
    name={<><span className="font-medium">{person.name}</span>{person.aliases.length > 0 && <span className="ml-2 text-[12px] text-muted-foreground">{person.aliases.join(" · ")}</span>}</>}>
    {under && <span className={cn(caption, "truncate")}>{under}</span>}
    <MetaLine className="mt-0.5">{[
      person.timezoneInvalid ? <span key="zone" className="text-warn">{t("memory.person.badTimezone")}</span>
        : time && <span key="zone" className="inline-flex items-center gap-1 tabular-nums"><Clock className="size-3 shrink-0 self-center" aria-hidden="true" />{time}</span>,
      ...(channels.length ? channels : [t("memory.person.noChannels")]),
    ]}</MetaLine>
  </Item>;
}

function PeopleList({ people, onOpen }: { people: WebMemoryPerson[]; onOpen: (path: string) => void }) {
  return <ul className={rowList}>{people.map((person) => <PersonRow key={person.path} person={person} onOpen={onOpen} />)}</ul>;
}

/** The loop's marks on a list item: findings still to handle, and a change in the last 7 days. */
function LoopMarks({ marks }: { marks?: WebMemoryMarks }) {
  const { t } = useTranslation("study");
  if (!marks) return null;
  return <>
    {marks.openChecks > 0 && <span className={cn(chip, chipTint.check)} data-memory-mark="check">
      <TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checks", { count: marks.openChecks })}</span>}
    {marks.changedAt !== undefined && <span className={cn(chip, chipTint.changed)} data-memory-mark="changed">{t("memory.mark.changed")}</span>}
  </>;
}

/** The loop at a glance, over public files only, as one line of the page; its findings open the list. */
function LoopLine({ loop, onFindings }: { loop: WebMemoryLoop; onFindings: () => void }) {
  const { t } = useTranslation("study");
  const toHandle = loop.open + loop.waitingOwner;
  const facts: ReactNode[] = [
    <span key="checked" className="text-foreground">{t("memory.loop.checked", { count: loop.checked })}</span>,
    loop.waiting > 0 && t("memory.loop.waiting", { count: loop.waiting }),
    toHandle > 0 && <span key="open" className="font-medium text-warn">{t("memory.loop.open", { count: toHandle })}</span>,
    t("memory.loop.changedToday", { count: loop.changedToday }),
    loop.noDescription > 0 && t("memory.loop.noDescription", { count: loop.noDescription }),
    loop.outside > 0 && t("memory.loop.outside", { count: loop.outside }),
    loop.lastRunAt ? t("memory.loop.lastRun", { when: formatWhen(loop.lastRunAt) }) : t("memory.loop.noRun"),
    t("memory.loop.publicOnly"),
  ].filter(Boolean);
  return <div className={cn(gutter, sectionGap, "flex items-baseline gap-x-5 gap-y-1 text-[13px] leading-5 text-muted-foreground @max-[520px]/study:flex-col")} data-memory-loop>
    <p className="m-0 min-w-0 flex-1 text-pretty">
      <ShieldCheck className="mr-1.5 inline-block size-3.5 align-[-2.5px] text-primary" strokeWidth={1.75} aria-hidden="true" />
      <span className="mr-1.5 font-medium whitespace-nowrap text-foreground">{t("memory.loop.title")}</span>{" "}
      {/* A dot stays with the fact before it: no line starts with one. */}
      {facts.map((fact, i) => <span key={i}>{fact}{i < facts.length - 1 && <span aria-hidden="true">{"\u00a0· "}</span>}</span>)}
    </p>
    <button type="button" onClick={onFindings} className={cn(textLink, "text-[12.5px] leading-5")}>{t("memory.loop.allFindings")}<ChevronRight className="size-3" aria-hidden="true" /></button>
  </div>;
}

/** Set when a finding is opened from the list: the reader scrolls to its lines. */
let pendingCheck: number | null = null;

/** Every finding still to handle, by file: lens, status, when. Never why. One table, so a line between its files. */
function ChecksView({ reload, onOpen }: { reload: number; onOpen: (path: string, id: number) => void }) {
  const { t } = useTranslation("study");
  const [list] = useResource<WebMemoryChecks>("/memory/checks", reload);
  const byFile = useMemo(() => {
    const out = new Map<string, WebMemoryChecks["checks"]>();
    if (list.state === "ready") for (const c of list.value.checks) out.set(c.path, [...(out.get(c.path) ?? []), c]);
    return [...out];
  }, [list]);
  return <Status resource={list} empty={list.state === "ready" && byFile.length === 0 ? <Empty icon={<ShieldCheck strokeWidth={1.75} />}>{t("memory.loop.noFindings")}</Empty> : undefined}>
    <p className={cn(meta, gutter, "mt-0 mb-3 max-w-[68ch]")}>{t("memory.loop.findingsNote")} {t("memory.loop.publicOnly")}</p>
    {list.state === "ready" && list.value.truncated && <p className={cn(meta, gutter, "mt-0 mb-3")}>{t("memory.loop.truncated")}</p>}
    <ul className="m-0 list-none divide-y p-0" data-memory-checks>
      {byFile.map(([path, checks]) => <li key={path} className="py-2.5 first:pt-0 last:pb-0">
        <span className={cn(gutter, "mb-0.5 block truncate font-mono text-[13px] leading-6 font-medium")} title={path}>{path}</span>
        <ul className="m-0 list-none p-0">{checks.map((c) => <li key={c.id}>
          <button type="button" data-press="row" onClick={() => onOpen(c.path, c.id)}
            className={cn(rowHover, "flex w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-[10px] px-3 py-1.5 text-left text-[13px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset pointer-coarse:py-2")}>
            <span className={cn(chip, chipTint.check)}><TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checkLens", { lens: t(`memory.lens.${lensKey(c.lens)}`) })}</span>
            {/* Where the three do not fit on a line, when it was found goes under what was found. */}
            <span className="min-w-[min(100%,9rem)] flex-1 truncate">{t(`memory.verdict.${c.verdict}`)} · {t(`memory.status.${c.status}`)}</span>
            <span className={cn(meta, "shrink-0 tabular-nums")}>{formatWhen(c.createdAt)}</span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground @max-[520px]/study:hidden" aria-hidden="true" />
          </button></li>)}</ul>
      </li>)}
    </ul>
  </Status>;
}
const LENSES = ["evidence", "temporal", "preservation", "placement"] as const;
/** A lens this page has words for, else "other" (a later daemon may add one). */
const lensKey = (lens: string): (typeof LENSES)[number] | "other" => (LENSES as readonly string[]).includes(lens) ? lens as (typeof LENSES)[number] : "other";

const monoName = "font-mono text-[13px] font-medium";

function FileList({ files, onOpen, when, current }: { files: WebMemoryFileCard[]; onOpen: (path: string) => void; when: (ms: number) => string; current?: string }) {
  return <ul className={rowList} data-memory-files>
    {files.map((file) => <Item key={file.path} face={<Face icon={FileText} />} name={<span className={monoName}>{basename(file.path)}</span>} marks={file.marks} when={when(file.modifiedAt)}
      current={current === file.path} onClick={() => onOpen(file.path)}><Description text={file.description} /></Item>)}
  </ul>;
}

function FolderList({ folders, onGo, when }: { folders: WebMemoryOverview["folders"]; onGo: (view: View) => void; when: (ms: number) => string }) {
  const { t } = useTranslation("study");
  return <ul className={rowList}>
    {folders.map((folder) => <Item key={folder.path} face={<Face icon={Folder} />} marks={folder.marks} when={when(folder.modifiedAt)} onClick={() => onGo({ kind: "folder", path: folder.path, section: "folders" })}
      name={<><span className={monoName}>{folder.path}/</span> <span className="ml-1 text-[12px] text-muted-foreground">{t("memory.files", { count: folder.files })}</span></>}>
      <Description text={folder.description} /></Item>)}
  </ul>;
}

function GroupList({ groups, onGo, when }: { groups: WebMemoryGroup[]; onGo: (view: View) => void; when: (ms: number) => string }) {
  const { t } = useTranslation("study");
  return <ul className={rowList}>
    {groups.map((group) => <Item key={group.dir} face={<Face icon={MessageCircle} />} marks={group.marks} when={when(group.modifiedAt)} onClick={() => onGo({ kind: "folder", path: `groups/${group.dir}`, section: "groups" })}
      name={<span className={group.title ? "font-medium" : "text-muted-foreground"}>{group.title ?? t("memory.group.noConversation")}</span>}>
      <span className={cn(caption, "truncate")}>{group.channel ? t("memory.group.meta", { channel: group.channel === "telegram" || group.channel === "imessage" ? t(`memory.channel.${group.channel}`) : group.channel, files: t("memory.files", { count: group.files }) }) : t("memory.files", { count: group.files })}</span>
      <span className="mt-0.5 block truncate font-mono text-[11.5px] leading-[17px] text-muted-foreground" title={`groups/${group.dir}`}>groups/{shortDir(group.dir)}</span>
    </Item>)}
  </ul>;
}

/** A group folder's name is its session key's file stem: long; shown with its middle cut. */
function shortDir(dir: string): string {
  return dir.length > 28 ? `${dir.slice(0, 18)}…${dir.slice(-6)}` : dir;
}

function SectionAll({ section, overview, onOpen, onGo }: { section: Section; overview: WebMemoryOverview; onOpen: (path: string) => void; onGo: (view: View) => void }) {
  const when = useShortWhen();
  if (section === "people") return <PeopleList people={overview.people} onOpen={onOpen} />;
  if (section === "groups") return <GroupList groups={overview.groups} onGo={onGo} when={when} />;
  if (section === "folders") return <FolderList folders={overview.folders} onGo={onGo} when={when} />;
  return <FileList files={overview.topics} onOpen={onOpen} when={when} />;
}

/** The pages each folder last showed, by path (a few). */
const folderPages = new Map<string, WebMemoryFolderPage[]>();

/** One folder, a page at a time: its README's description, its files (by month when dated) and its subfolders. */
function FolderView({ path, reload, overview, onOpen, onFolder }: { path: string; reload: number; overview?: WebMemoryOverview; onOpen: (path: string) => void; onFolder: (path: string) => void }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  const when = useShortWhen();
  // The pages already shown come back with the folder (Back from a file on page 2 lands on page 2), and they are all
  // read again, page 1 first, each from the cursor the fresh page before it gives: the old pages stay on screen until
  // as many fresh ones are in, so no file is shown twice or missed when the folder changed meanwhile. A reload does the same.
  const [cursor, setCursor] = useState<string | null>(null);
  const [pages, setPages] = useState<WebMemoryFolderPage[]>(() => folderPages.get(path) ?? []);
  const want = useRef(Math.max(1, pages.length));
  const building = useRef<WebMemoryFolderPage[]>([]);
  // Reading the pages shown again: Show more waits until that is done.
  const [syncing, setSyncing] = useState(pages.length > 0);
  useEffect(() => {
    folderPages.delete(path); folderPages.set(path, pages);
    while (folderPages.size > 20) folderPages.delete(folderPages.keys().next().value!);
  }, [path, pages]);
  const [page, retry] = useResource<WebMemoryFolderPage>(`/memory/folder?path=${encodeURIComponent(path)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, reload);
  const seen = useRef(reload);
  if (seen.current !== reload) { seen.current = reload; want.current = Math.max(1, pages.length); building.current = []; setSyncing(pages.length > 0); if (cursor) setCursor(null); }
  useEffect(() => {
    if (page.state !== "ready" || page.value.path !== path) return;
    const fresh = page.value; const built = building.current;
    if (built.includes(fresh)) return;
    if (!cursor) building.current = [fresh];
    else if (built.at(-1)?.nextCursor === cursor) building.current = [...built, fresh];
    else return;
    if (building.current.length < want.current && fresh.nextCursor) setCursor(fresh.nextCursor);
    else { want.current = building.current.length; setPages(building.current); setSyncing(false); }
  }, [page, cursor, path]);
  const failed = page.state === "error" && pages.length > 0;
  const more = () => {
    if (syncing) return;
    const next = pages.at(-1)?.nextCursor;
    if (!next) return;
    want.current = pages.length + 1; building.current = pages;
    setCursor(next);
  };
  const first = pages[0];
  const files = pages.flatMap((p) => p.files);
  const last = pages.at(-1);
  const months = useMemo(() => {
    if (!first?.dated) return [{ month: "", files }];
    const out: Array<{ month: string; files: WebMemoryFileCard[] }> = [];
    for (const file of files) {
      const month = /^(\d{4}-\d{2})/.exec(basename(file.path))?.[1] ?? "";
      if (out.at(-1)?.month === month) out.at(-1)!.files.push(file); else out.push({ month, files: [file] });
    }
    return out;
  }, [files, first?.dated]);
  const group = /^groups\/([^/]+)$/i.exec(path);
  const title = group ? overview?.groups.find((g) => g.dir === group[1]) : undefined;
  return <Status resource={first ? { state: "ready", value: first } : page}>
    {first && <div data-memory-folder={path}>
      <header className={cn(gutter, sectionGap)}>
        <h2 className="m-0 flex flex-wrap items-baseline gap-x-2 text-[15px] leading-6 font-medium">
          {title ? <>{title.title ?? t("memory.group.noConversation")} <span className="font-mono text-[11.5px] font-normal text-muted-foreground [overflow-wrap:anywhere]">{path}</span></>
            : <span className="font-mono text-[14px]">{path}/</span>}
          <span className={cn(meta, "font-normal tabular-nums")}>{t("memory.files", { count: first.total })}</span></h2>
        {!group && (first.description ? <p className="mt-1 mb-0 max-w-[68ch] text-[13px] leading-5 text-muted-foreground">{first.description}</p>
          : <p className="mt-1 mb-0 text-[12.5px] leading-5 text-warn">{t("memory.noDescription", { agent })}</p>)}
        {(first.truncated) && <p className={cn(meta, "mt-1 mb-0")}>{t("memory.partial")}</p>}
      </header>
      {first.folders.length > 0 && <ul className={cn(rowList, sectionGap)} aria-label={t("memory.subfolders")}>
        {first.folders.map((folder) => <Item key={folder.path} face={<Face icon={Folder} />} when={folder.modifiedAt > 0 ? when(folder.modifiedAt) : undefined} onClick={() => onFolder(folder.path)}
          name={<span className={monoName}>{basename(folder.path)}/</span>}><span className={caption}>{t("memory.files", { count: folder.files })}</span></Item>)}
      </ul>}
      {months.map((m) => <div key={m.month || "all"} className={sectionGap}>
        {m.month && <h3 className={cn(gutter, "m-0 mb-0.5 font-mono text-[12px] leading-[18px] font-medium text-muted-foreground")}>{m.month}</h3>}
        {m.files.length > 0 && <FileList files={m.files} onOpen={onOpen} when={when} />}
      </div>)}
      {failed && <p className={cn(meta, gutter, "m-0 flex items-center gap-2")} role="status">{t("memory.staleFolder")}
        <button type="button" data-press="control" onClick={retry} className={textLink}>{t("memory.retry")}</button></p>}
      {last?.nextCursor && !failed && <button type="button" data-press="control" onClick={more} disabled={page.state === "loading" || syncing}
        className="mx-auto block h-8 cursor-pointer rounded-lg px-3 text-[13px] font-medium text-muted-foreground outline-none transition-[background-color,color,scale] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-9">{t("memory.showMore")}</button>}
    </div>}
  </Status>;
}

/** What fits no section is found here. */
function TreeView({ reload, onOpen }: { reload: number; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const [tree] = useResource<WebMemoryTree>("/memory/tree", reload);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const entries = tree.state === "ready" ? tree.value.entries : [];
  const visible = entries.filter((entry) => !entry.path.split("/").slice(0, -1).some((_, i, parts) => collapsed.has(parts.slice(0, i + 1).join("/"))));
  return <Status resource={tree}>
    <ul className="m-0 list-none p-0" data-memory-tree>{visible.map((entry) => {
      const depth = entry.path.split("/").length - 1;
      const isOpen = !collapsed.has(entry.path);
      return <li key={entry.path}><button type="button" data-press="row" style={{ paddingLeft: 12 + depth * 16 }} aria-expanded={entry.kind === "directory" ? isOpen : undefined}
        onClick={() => entry.kind === "file" ? onOpen(entry.path) : setCollapsed((old) => { const next = new Set(old); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path); return next; })}
        className={cn(rowHover, "flex w-full items-center gap-1.5 rounded-[10px] py-1.5 pr-3 text-left text-[13px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset pointer-coarse:py-2")}>
        {entry.kind === "directory" ? <><ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} /><Folder className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} /></>
          : <FileText className="ml-5 size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
        <span className={cn("min-w-0 truncate", entry.kind === "directory" && "font-medium")} title={basename(entry.path)}>{basename(entry.path)}</span></button></li>;
    })}</ul>
    {tree.state === "ready" && tree.value.truncated && <p className={cn(meta, gutter, "mt-3 mb-0")}>{t("memory.treeTruncated")}</p>}
  </Status>;
}

/** The server leaves journals out. */
function SearchResults({ query, reload, overview, onOpen }: { query: string; reload: number; overview?: WebMemoryOverview; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const [search] = useResource<WebMemorySearch>(`/memory/search?q=${encodeURIComponent(query)}`, reload);
  const groups = useMemo(() => {
    const out = new Map<Section, WebMemorySearch["results"]>();
    if (search.state !== "ready") return out;
    for (const hit of search.value.results) {
      const section = sectionOf(hit.path, overview);
      out.set(section, [...(out.get(section) ?? []), hit]);
    }
    return out;
  }, [search, overview]);
  const order: Section[] = ["you", "people", "groups", "topics", "folders", "journals", "other"];
  return <Status resource={search} empty={search.state === "ready" && !search.value.results.length ? <p className={cn(gutter, "m-0 text-[13px] leading-5 text-muted-foreground")}>{t("memory.noMatches")}</p> : undefined}>
    <div data-memory-search>{order.filter((s) => groups.has(s)).map((section) => <section key={section} className={sectionGap}>
      <Heading title={t(SECTION_KEYS[section])} count={groups.get(section)!.length} />
      <ul className="m-0 list-none p-0">{groups.get(section)!.map((hit, i) => <li key={`${hit.path}:${hit.line}:${i}`}>
        <button type="button" data-press="row" onClick={() => onOpen(hit.path)} className={cn(row, rowHover, "block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset")}>
          <span className={cn(meta, "block truncate font-mono")} title={hit.path}>{hit.path}:{hit.line}</span>
          <span className="mt-0.5 block truncate text-[13px] leading-5">{hit.text}</span></button></li>)}</ul>
    </section>)}
    {search.state === "ready" && search.value.truncated && <p className={cn(meta, gutter, "m-0")}>{t("memory.searchTruncated")}</p>}</div>
  </Status>;
}

/** The rest of a file's section beside it: compact rows, the open one marked. */
function SideList({ files, onOpen, when, current, more }: { files: WebMemoryFileCard[]; onOpen: (path: string) => void; when: (ms: number) => string; current: string; more?: () => void }) {
  const { t } = useTranslation("study");
  return <ul className="m-0 list-none space-y-px p-0">
    {files.map((file) => <li key={file.path}><button type="button" data-press="row" onClick={() => onOpen(file.path)} aria-current={current === file.path ? "true" : undefined} className={sideRow}>
      <span className="flex min-w-0 items-center gap-2"><span className="min-w-0 flex-1 truncate font-mono text-[12.5px] leading-5 font-medium">{basename(file.path)}</span>
        {file.marks && file.marks.openChecks > 0 && <span className={cn(chip, chipTint.check)}><span aria-hidden="true">{file.marks.openChecks}</span><span className="sr-only">{t("memory.mark.checks", { count: file.marks.openChecks })}</span></span>}
        <span className={cn(meta, "shrink-0 tabular-nums")}>{when(file.modifiedAt)}</span></span>
      <span className={cn("line-clamp-2 text-[12px] leading-[17px]", file.description ? "text-muted-foreground" : "text-warn")}>{file.description ?? t("memory.noDescriptionShort")}</span>
    </button></li>)}
    {more && <li><button type="button" onClick={more} className={cn(textLink, "mx-3 mt-1.5")}>{t("memory.all")}<ChevronRight className="size-3" aria-hidden="true" /></button></li>}
  </ul>;
}

/** The people beside an open record. */
function SidePeople({ people, onOpen, current }: { people: WebMemoryPerson[]; onOpen: (path: string) => void; current: string }) {
  return <ul className="m-0 list-none space-y-px p-0">
    {people.map((person) => <li key={person.path}><button type="button" data-press="row" data-memory-person={person.path} onClick={() => onOpen(person.path)} aria-current={current === person.path ? "true" : undefined}
      className={cn(sideRow, "flex items-center gap-2.5")}>
      <Avatar name={person.name} small />
      <span className="min-w-0 flex-1"><span className="block truncate text-[13px] leading-5 font-medium">{person.name}</span>
        {person.aliases.length > 0 && <span className="block truncate text-[12px] leading-[17px] text-muted-foreground">{person.aliases.join(" · ")}</span>}</span>
    </button></li>)}
  </ul>;
}

/** The text below a file's frontmatter, and how many lines that block took. */
export function bodyOf(content: string): { body: string; offset: number; fields: string[] } {
  const lines = content.split("\n");
  if (lines[0]?.replace(/^\uFEFF/, "").trim() !== "---") return { body: content, offset: 0, fields: [] };
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (close < 0) return { body: content, offset: 0, fields: [] };
  return { body: lines.slice(close + 1).join("\n"), offset: close + 1, fields: lines.slice(1, close) };
}

/** Frontmatter lines the reader does not show otherwise: not the description (shown above), never a handle, not a people record's own fields (on its card). */
export function otherFields(fields: string[], person: boolean): string[] {
  const shown = new Set(["telegram", "imessage", ...(person ? ["name", "aliases", "timezone"] : [])]);
  const out: string[] = []; let skipping = false;
  for (const line of fields) {
    // Keys are read as the people parser reads them (trimmed), so an indented handle is still a handle.
    const key = /^([A-Za-z][\w-]*)\s*:/.exec(line.trim())?.[1]?.toLowerCase();
    // The description is shown above only as the server reads it: lowercase, at the start of a line.
    if (key !== undefined) skipping = shown.has(key) || /^description\s*:/.test(line);
    else if (!/^\s/.test(line)) skipping = false;
    if (!skipping && line.trim()) out.push(line);
  }
  return out;
}

/** A file's section: as the server reads it once this file has loaded (not the last one, still shown while it loads), else as its path says. */
function fileSection(path: string, shown: WebMemoryFile | null, overview: WebMemoryOverview | undefined): Section {
  if (shown?.path === path && shown.category) return SECTION_OF[shown.category] ?? "other";
  return sectionOf(path, overview);
}

/** A file: crumbs, the rest of its section beside it on a wide screen, then the file. */
function Reader({ path, reload, overview, onOpen, onBack, onSection }: { path: string; reload: number; overview?: WebMemoryOverview;
  onOpen: (path: string) => void; onBack: (section: Section) => void; onSection: (section: Section) => void }) {
  const { t } = useTranslation("study");
  const when = useShortWhen();
  const [file] = useResource<WebMemoryFile>(`/memory/file?path=${encodeURIComponent(path)}`, reload);
  // The last file read stays on screen, dimmed, while the next one loads.
  const [lastFile, setLastFile] = useState<WebMemoryFile | null>(null);
  if (file.state === "ready" && lastFile !== file.value) setLastFile(file.value);
  const shown = file.state === "ready" ? file.value : file.state === "loading" ? lastFile : null;
  const section = fileSection(path, shown, overview);
  const parent = parentOf(path);
  const listsFolder = (section === "folders" || section === "groups" || section === "journals") && parent !== "";
  const [siblings] = useResource<WebMemoryFolderPage>(listsFolder ? `/memory/folder?path=${encodeURIComponent(parent)}` : null, reload);
  let side: ReactNode = null;
  if (section === "topics" && overview) side = <SideList files={overview.topics} onOpen={onOpen} when={when} current={path} />;
  else if (section === "people" && overview) side = <SidePeople people={overview.people} onOpen={onOpen} current={path} />;
  else if (listsFolder && siblings.state === "ready") side = <SideList files={siblings.value.files} onOpen={onOpen} when={when} current={path}
    more={siblings.value.nextCursor ? () => { window.location.hash = placeHash({ kind: "folder", path: parent, section }); } : undefined} />;
  const toFolder = () => { window.location.hash = placeHash({ kind: "folder", path: parent, section }); };
  const crumbs = [{ label: t("memory.home"), onClick: () => { window.location.hash = "#study/memory"; } },
    section === "journals" ? { label: t(SECTION_KEYS[section]), onClick: toFolder }
      : { label: t(SECTION_KEYS[section]), onClick: () => onSection(section) },
    ...(listsFolder && section !== "journals" ? [{ label: folderLabel(parent, overview), onClick: toFolder, mono: true }] : []),
    { label: basename(path), mono: true }];
  return <div>
    <Crumbs items={crumbs} onBack={() => onBack(section)} />
    <div className={side ? besideGrid : undefined}>
      {side && <aside className={besideList} data-memory-side>{side}</aside>}
      <Status resource={shown ? { state: "ready", value: shown } : file}>
        {shown && <FileBody file={shown} dim={file.state === "loading"} />}
      </Status>
    </div>
  </div>;
}

/** The loop's marks on a file's lines, for the renderer: a finding's lines over a change's. */
function useLineMarks(marks: WebMemoryFileMarks | undefined): MemoryLineMark[] {
  const { t } = useTranslation("study");
  return useMemo(() => !marks ? [] : [
    ...marks.changed.map((c): MemoryLineMark => ({ from: c.from, to: c.to, kind: "changed", label: t("memory.mark.changed"),
      note: t("memory.mark.note", { when: formatWhen(c.at), origin: t(`memory.origin.${originKey(c.origin)}`) }) })),
    ...marks.checks.flatMap((c): MemoryLineMark[] => c.from !== undefined && c.to !== undefined
      ? [{ from: c.from, to: c.to, kind: "check", label: t("memory.mark.checkLens", { lens: t(`memory.lens.${lensKey(c.lens)}`) }), checkId: c.id }] : []),
  ], [marks, t]);
}
const ORIGINS = ["turn", "pass", "upkeep", "group", "task", "outside"] as const;
const originKey = (origin: string): (typeof ORIGINS)[number] | "other" => (ORIGINS as readonly string[]).includes(origin) ? origin as (typeof ORIGINS)[number] : "other";

/** What the nightly check found on this file: how many, which lenses, when, where it stands. Never why. */
function CheckBanner({ checks }: { checks: WebMemoryFileMarks["checks"] }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  const lenses = [...new Set(checks.map((c) => t(`memory.lens.${lensKey(c.lens)}`)))].join(" · ");
  const latest = checks.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
  const statuses = [...new Set(checks.map((c) => t("memory.mark.verdictStatus", { verdict: t(`memory.verdict.${c.verdict}`), status: t(`memory.status.${c.status}`) })))].join(" · ");
  const unplaced = checks.filter((c) => c.from === undefined).length;
  return <div role="note" className="mb-5 flex gap-2.5 rounded-xl bg-warn/[0.1] px-3.5 py-3 text-[13px] leading-5" data-memory-banner>
    <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
    <div className="min-w-0">
      <p className="m-0"><span className="font-medium">{t("memory.mark.banner", { count: checks.length, lenses })}</span>{" "}
        <span className="text-muted-foreground">{t("memory.mark.bannerMeta", { when: formatWhen(latest.createdAt), status: statuses })}</span></p>
      <p className="m-0 mt-0.5 text-muted-foreground">{t("memory.mark.bannerNote", { agent })}{unplaced > 0 && <> {t("memory.mark.noLine")}</>}</p>
    </div>
  </div>;
}

/** The file itself: a quiet header (its path, the loop's marks, when it changed, what it is for), then its text. */
function FileBody({ file, dim }: { file: WebMemoryFile; dim: boolean }) {
  const { t } = useTranslation("study");
  const { body, fields, offset } = bodyOf(file.content);
  const lines = useLineMarks(file.marks);
  // Lines of the body only (the frontmatter is not drawn as text, so nothing there could show as marked).
  const changedLines = new Set((file.marks?.changed ?? []).flatMap((c) => Array.from({ length: c.to - c.from + 1 }, (_, i) => c.from + i)).filter((n) => n > offset)).size;
  const checks = file.marks?.checks ?? [];
  const article = useRef<HTMLElement>(null);
  // Opened from the findings list: to the finding's lines, once they are drawn.
  useEffect(() => {
    if (pendingCheck === null || dim) return;
    const id = pendingCheck; pendingCheck = null;
    const target = article.current?.querySelector(`[data-memory-checks~="${id}"]`) ?? article.current?.querySelector("[data-memory-banner]");
    target?.scrollIntoView({ block: "center" });
  }, [file, dim]);
  const person = file.person;
  const extra = otherFields(fields, !!person || file.category === "person");
  return <article ref={article} className={cn(reader, "transition-opacity duration-150", dim && "opacity-60")} aria-label={file.path} aria-busy={dim || undefined} data-memory-file={file.path}>
    <header className="mb-5">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="m-0 font-mono text-[13px] leading-5 font-medium [overflow-wrap:anywhere]">{file.path}</h2>
        {changedLines > 0 && <span className={cn(chip, chipTint.changed)}>{t("memory.mark.changedLines", { count: changedLines })}</span>}
        {checks.length > 0 && <span className={cn(chip, chipTint.check)}><TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checks", { count: checks.length })}</span>}
        <span className={cn(meta, "ml-auto tabular-nums")}>{t("memory.updated", { when: formatWhen(file.modifiedAt) })}</span></div>
      {file.description && <p className="mt-1 mb-0 max-w-[68ch] text-[13px] leading-5 text-muted-foreground">{file.description}</p>}
    </header>
    {checks.length > 0 && <CheckBanner checks={checks} />}
    {person && <dl className="mt-0 mb-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1.5 text-[13px] leading-5" data-memory-person-fields>
      <dt className="text-muted-foreground">{t("memory.person.name")}</dt><dd className="m-0 font-medium">{person.name}</dd>
      {person.aliases.length > 0 && <><dt className="text-muted-foreground">{t("memory.person.aliases")}</dt><dd className="m-0">{person.aliases.join(" · ")}</dd></>}
      {person.timezone && <><dt className="text-muted-foreground">{t("memory.person.timezone")}</dt><dd className="m-0 flex flex-wrap items-center gap-1.5"><span className="font-mono text-[12px]">{person.timezone}</span><LocalTime person={person} /></dd></>}
      <dt className="text-muted-foreground">{t("memory.person.channels")}</dt><dd className="m-0 flex flex-wrap items-center gap-1.5"><Channels person={person} /></dd>
    </dl>}
    {extra.length > 0 && <details className="group mt-0 mb-4 text-[12px] leading-[18px]" data-memory-fields>
      <summary className="-ml-0.5 flex w-fit cursor-pointer list-none items-center gap-1 rounded text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />{t("memory.otherFields", { count: extra.length })}</summary>
      <pre className="mt-1.5 mb-0 overflow-x-auto rounded-lg bg-block px-3 py-2 font-mono text-[12px] leading-[1.6]">{extra.join("\n")}</pre>
    </details>}
    {file.hiddenLines > 0 && <p className={cn(meta, "mt-0 mb-4 flex items-center gap-1.5")}><Lock className="size-3 shrink-0" aria-hidden="true" />{t("memory.hiddenLines", { count: file.hiddenLines })}</p>}
    <div className={readerText}><MemoryText lines={lines} offset={offset}>{body}</MemoryText></div>
    {lines.length > 0 && <div className={cn(meta, "mt-7 flex flex-wrap items-center gap-x-4 gap-y-1")} data-memory-legend>
      {lines.some((l) => l.kind === "changed") && <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-changed/[0.3]" aria-hidden="true" />{t("memory.mark.legendChanged")}</span>}
      {lines.some((l) => l.kind === "check") && <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-warn/[0.3]" aria-hidden="true" />{t("memory.mark.legendCheck")}</span>}
    </div>}
  </article>;
}
