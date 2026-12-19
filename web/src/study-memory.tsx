import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Archive, ChevronLeft, ChevronRight, Clock, FileText, Folder, FolderTree, Lock, MessageCircle, Search, ShieldCheck, TriangleAlert, X } from "lucide-react";
import type { WebMemoryCategory, WebMemoryChecks, WebMemoryFile, WebMemoryFileCard, WebMemoryFileMarks, WebMemoryFolderPage, WebMemoryGroup, WebMemoryLoop,
  WebMemoryMarks, WebMemoryOverview, WebMemoryPerson, WebMemorySearch, WebMemoryTree, WebPersonaList, WebPersonaName } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { MemoryText, type MemoryLineMark } from "./markdown.js";
import { formatWhen, memoryFileHash, memoryPathFromFocus, useResource } from "./study-data.js";
import { formatDate, formatList, formatNumber } from "./i18n/format.js";
import { useTranslation } from "./i18n/index.js";
import { card, Empty, meta, Status, type Mutator } from "./study-ui.js";
import { CoreSelf, CoreSelfSide, isPersonaFile, PersonaFileView } from "./study-persona.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:memory.section.*
// i18n-dynamic: study:memory.channel.*
// i18n-dynamic: study:memory.lens.*
// i18n-dynamic: study:memory.status.*
// i18n-dynamic: study:memory.origin.*
// i18n-dynamic: study:memory.verdict.*

/**
 * The Study's Memory page (`docs/web-ui.md`, Memory): one page in sections —
 * you, people, groups, topics, folders, journal, other — from
 * `/memory/overview`, each opening a file, a folder or the whole list; a file
 * opens in a reader with the rest of its section beside it on a wide screen.
 * A file is `#study/memory/<path>` (links from activity cards open it the
 * same way); the browser's Back, or the crumbs, return to where the page was.
 * Above it all, Core self: the workspace's persona files (`study-persona.tsx`),
 * which the owner can edit here.
 */

type Section = "you" | "people" | "groups" | "topics" | "folders" | "journals" | "other" | "tree";
type View = { kind: "home" } | { kind: "section"; section: Section } | { kind: "folder"; path: string; section: Section } | { kind: "tree" } | { kind: "checks" };
const SECTION_KEYS = {
  you: "memory.section.you", people: "memory.section.people", groups: "memory.section.groups", topics: "memory.section.topics",
  folders: "memory.section.folders", journals: "memory.section.journals", other: "memory.section.other", tree: "memory.section.tree",
} as const satisfies Record<Section, string>;
const SECTION_OF: Record<WebMemoryCategory, Section> = {
  you: "you", person: "people", group: "groups", topic: "topics", folder: "folders", journal: "journals", archive: "other", other: "other",
};
/** How many of each section the home page shows before **All**. */
const FIRST = { people: 6, groups: 5, topics: 8, folders: 8 } as const;
const row = "flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-foreground/[0.06] max-phone:px-3.5";
const icon = "mt-0.5 size-4 shrink-0 text-muted-foreground";

const lower = (s: string) => s.toLowerCase();
const basename = (path: string) => path.split("/").at(-1) ?? path;
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** Where the page files `path`, from the overview (for search results and older daemons' files). */
export function sectionOf(path: string, overview: WebMemoryOverview | undefined): Section {
  if (!overview) return "other";
  if (path === overview.you.core?.path || path === overview.you.person?.path) return "you";
  const parts = path.split("/");
  if (parts.length >= 3 && lower(parts[0]) === "groups") return "groups";
  if (overview.people.some((p) => p.path === path)) return "people";
  const dirs = parts.slice(0, -1).map(lower);
  if (dirs.includes("journal")) return "journals";
  if (dirs.includes("archive")) return "other";
  if (parts.length === 1) return overview.topics.some((t) => t.path === path) ? "topics" : "other";
  return overview.folders.some((f) => f.path === parts[0]) ? "folders" : "other";
}

/** A short time for a list: the time today, "Yesterday", else the date. */
function useShortWhen() {
  const { t } = useTranslation("study");
  return (ms: number) => {
    const date = new Date(ms); const now = new Date();
    if (date.toDateString() === now.toDateString()) return formatWhen(ms);
    if (new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString() === date.toDateString()) return t("memory.yesterday");
    return formatDate(date, { month: "numeric", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  };
}

/** The scrolling panel the page sits in: kept and restored around a file, so Back lands where the owner was. */
function scrollPanel(element: HTMLElement | null): HTMLElement | null {
  return element?.closest<HTMLElement>('[role="tabpanel"]') ?? null;
}

/**
 * Every place on the page is a hash, so the browser's Back and Forward walk
 * it: `#study/memory` (home), `#study/memory/<file path>` (a file: it ends in
 * `.md`), `#study/memory/~people` (a section's whole list), `~tree`, and
 * `~d<folder path>/` (a folder: it ends in `/`, so a folder named `x.md` is
 * still a folder), `~long<n>` (a file whose path is too long for a link) and
 * `~self~SOUL.md` (a persona file, at the workspace root, not in memory/).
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

  if (place.kind === "self") return <div ref={anchor}>
    <Crumbs items={[{ label: t("memory.home"), onClick: () => go({ kind: "home" }) }, { label: t("memory.self.title"), onClick: () => go({ kind: "home" }) }, { label: place.name, mono: true }]}
      onBack={() => back("you")} />
    <div className="grid grid-cols-[220px_minmax(0,1fr)] items-start gap-5 max-[900px]:grid-cols-1">
      <aside className="max-[900px]:hidden" data-memory-side>{persona.state === "ready" && <CoreSelfSide list={persona.value} current={place.name} onOpen={(name) => to({ kind: "self", name })} />}</aside>
      <PersonaFileView name={place.name} persona={persona} refetch={refetchPersona} mutator={mutator} />
    </div>
  </div>;
  if (value?.missing) return <Empty icon={<FileText strokeWidth={1.75} />}>{t("memory.missing")}</Empty>;
  if (place.kind === "file") return <div ref={anchor}><Reader path={place.path} reload={reload} overview={value} onOpen={open} onBack={back}
    onSection={(section) => go(section === "people" || section === "topics" || section === "folders" || section === "groups" ? { kind: "section", section } : { kind: "home" })} /></div>;
  const view: View = place;
  return <div ref={anchor} className="min-w-0" data-memory-view={view.kind}>
    {view.kind === "home" && persona.state === "ready" && <SelfSection list={persona.value} onOpen={(name) => to({ kind: "self", name })} />}
    {view.kind === "home" && <form onSubmit={submit} role="search" className="mb-3">
      <label htmlFor="memory-search" className="sr-only">{t("memory.search")}</label>
      <InputGroup className="bg-card">
        <InputGroupAddon align="inline-start"><Search strokeWidth={1.75} aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput id="memory-search" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t("memory.searchHint")} maxLength={200}
          className="px-2 text-[13px] md:text-[13px]" />
        {query && <InputGroupAddon align="inline-end">
          <Tip label={t("memory.clearSearch")}>
            <InputGroupButton aria-label={t("memory.clearSearch")} onClick={() => { setDraft(""); setQuery(""); }}><X /></InputGroupButton>
          </Tip>
        </InputGroupAddon>}
      </InputGroup>
    </form>}
    {view.kind === "home" && query ? <SearchResults query={query} reload={reload} overview={value} onOpen={open} />
      : view.kind === "home" ? <Status resource={overview}>{value && <Home overview={value} onOpen={open} onGo={go} />}</Status>
      : <>
        <Crumbs items={[{ label: t("memory.home"), onClick: () => go({ kind: "home" }) },
          ...(view.kind === "folder" ? [{ label: t(SECTION_KEYS[view.section]), onClick: view.section === "folders" || view.section === "groups" ? () => go({ kind: "section", section: view.section }) : undefined }] : []),
          { label: view.kind === "section" ? t(SECTION_KEYS[view.section]) : view.kind === "tree" ? t("memory.section.tree") : view.kind === "checks" ? t("memory.loop.findings") : folderLabel(view.path, value), mono: view.kind === "folder" }]}
          onBack={() => back(view.kind === "folder" ? view.section : "other")} />
        {view.kind === "section" && <Status resource={overview}>{value && <SectionAll section={view.section} overview={value} onOpen={open} onGo={go} />}</Status>}
        {view.kind === "folder" && <FolderView key={view.path} path={view.path} reload={reload} overview={value} onOpen={open} onFolder={(path) => go({ kind: "folder", path, section: view.section })} />}
        {view.kind === "tree" && <TreeView reload={reload} onOpen={open} />}
        {view.kind === "checks" && <ChecksView reload={reload} onOpen={(path, id) => { pendingCheck = id; open(path); }} />}
      </>}
  </div>;
}

function folderLabel(path: string, overview: WebMemoryOverview | undefined): string {
  const group = /^groups\/([^/]+)$/i.exec(path);
  if (group) return overview?.groups.find((g) => g.dir === group[1])?.title ?? path;
  return `${path}/`;
}

/** Memory › Section › name, with a back arrow; the last item is where the page is. */
function Crumbs({ items, onBack }: { items: Array<{ label: string; onClick?: () => void; mono?: boolean }>; onBack: () => void }) {
  const { t } = useTranslation("study");
  return <nav aria-label={t("memory.home")} className="mb-3.5 flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
    <Tip label={t("memory.back")}>
      <button type="button" data-press="icon" onClick={onBack} aria-label={t("memory.back")} className="-ml-1.5 grid size-7 shrink-0 place-items-center rounded-md hover:bg-foreground/[0.06] hover:text-foreground">
        <ChevronLeft className="size-4" strokeWidth={1.75} /></button>
    </Tip>
    {items.map((item, i) => <span key={i} className={cn("flex min-w-0 items-center gap-1.5", i === items.length - 1 && "min-w-0 shrink")}>
      {i > 0 && <ChevronRight className="size-3 shrink-0" aria-hidden="true" />}
      {item.onClick && i < items.length - 1
        ? <button type="button" onClick={item.onClick} title={item.label} className={cn("min-w-0 truncate rounded hover:text-foreground", item.mono && "font-mono text-[12px]")}>{item.label}</button>
        : <span aria-current={i === items.length - 1 ? "page" : undefined} className={cn("truncate", i === items.length - 1 && "text-foreground", item.mono && "font-mono text-[12px]")}>{item.label}</span>}
    </span>)}
  </nav>;
}

function SectionHead({ title, note, onAll, allLabel }: { title: string; note?: string; onAll?: () => void; allLabel?: string }) {
  const { t } = useTranslation("study");
  return <div className="mb-2.5 flex items-baseline gap-2">
    <h2 className="m-0 font-serif text-[20px] leading-tight font-normal tracking-[-0.2px]">{title}</h2>
    {note && <span className={meta}>{note}</span>}
    {onAll && <button type="button" onClick={onAll} aria-label={t("memory.allOf", { section: title })} className="ml-auto inline-flex items-center gap-0.5 text-[12px] text-primary hover:underline">{allLabel ?? t("memory.all")}<ChevronRight className="size-3" aria-hidden="true" /></button>}
  </div>;
}

/** Core self, above the rest of the page: the persona files every conversation is built from. */
function SelfSection({ list, onOpen }: { list: WebPersonaList; onOpen: (name: WebPersonaName) => void }) {
  const { t } = useTranslation("study");
  const when = useShortWhen();
  return <section data-memory-section="self" className="mt-1 mb-6">
    <SectionHead title={t("memory.self.title")} note={t("memory.self.note")} />
    <CoreSelf list={list} onOpen={onOpen} when={when} />
  </section>;
}

function Home({ overview, onOpen, onGo }: { overview: WebMemoryOverview; onOpen: (path: string) => void; onGo: (view: View) => void }) {
  const { t } = useTranslation("study");
  const when = useShortWhen();
  const o = overview;
  return <div data-memory-home className="[&>section+section]:mt-7 [&>section:first-of-type]:mt-1">
    {o.truncated && <p className={cn(meta, "mb-2")}>{t("memory.partial")}</p>}
    {o.loop && <LoopStrip loop={o.loop} onFindings={() => onGo({ kind: "checks" })} />}
    {(o.you.core || o.you.person) && <section data-memory-section="you">
      <SectionHead title={t("memory.section.you")} note={t("memory.sectionNote.you")} />
      <div className="grid grid-cols-[1.3fr_1fr] gap-3 max-phone:grid-cols-1">
        {o.you.core && <CoreCard core={o.you.core} onOpen={onOpen} />}
        {o.you.person && <PersonCard person={o.you.person} own onOpen={onOpen} />}
      </div>
    </section>}
    {o.people.length > 0 && <section data-memory-section="people">
      <SectionHead title={t("memory.section.people")} note={t("memory.sectionNote.people", { count: o.people.length })}
        onAll={o.people.length > FIRST.people ? () => onGo({ kind: "section", section: "people" }) : undefined} />
      <PeopleGrid people={o.people.slice(0, FIRST.people)} onOpen={onOpen} scroll />
    </section>}
    {o.groups.length > 0 && <section data-memory-section="groups">
      <SectionHead title={t("memory.section.groups")} note={t("memory.sectionNote.groups")}
        onAll={o.groups.length > FIRST.groups ? () => onGo({ kind: "section", section: "groups" }) : undefined} />
      <GroupList groups={o.groups.slice(0, FIRST.groups)} onGo={onGo} when={when} />
    </section>}
    {o.topics.length > 0 && <section data-memory-section="topics">
      <SectionHead title={t("memory.section.topics")} note={t("memory.sectionNote.topics", { count: o.topics.length })}
        onAll={o.topics.length > FIRST.topics ? () => onGo({ kind: "section", section: "topics" }) : undefined} />
      <FileList files={o.topics.slice(0, FIRST.topics)} onOpen={onOpen} when={when} />
    </section>}
    {o.folders.length > 0 && <section data-memory-section="folders">
      <SectionHead title={t("memory.section.folders")} note={t("memory.sectionNote.folders")}
        onAll={o.folders.length > FIRST.folders ? () => onGo({ kind: "section", section: "folders" }) : undefined} />
      <FolderList folders={o.folders.slice(0, FIRST.folders)} onGo={onGo} when={when} />
    </section>}
    {o.journals.map((journal) => <section key={journal.path} data-memory-section="journals">
      <SectionHead title={t("memory.section.journals")} allLabel={t("memory.journal.byMonth")}
        note={journal.latest ? t("memory.journal.summary", { count: journal.files, path: `${journal.path}/`, date: dateOf(journal.latest) }) : `${journal.path}/`}
        onAll={() => onGo({ kind: "folder", path: journal.path, section: "journals" })} />
      <div className={cn(card, "flex flex-wrap gap-1.5 px-4 py-3")}>
        {journal.recent.map((path) => <button key={path} type="button" data-press="control" onClick={() => onOpen(path)}
          className="rounded-md bg-secondary px-2.5 py-0.5 text-[12px] hover:bg-foreground/[0.1]">{dayLabel(path)}</button>)}
        {journal.files > journal.recent.length && <button type="button" onClick={() => onGo({ kind: "folder", path: journal.path, section: "journals" })}
          className="px-1.5 text-[12px] text-muted-foreground hover:text-foreground">{t("memory.journal.earlier", { count: journal.files - journal.recent.length })}</button>}
      </div>
    </section>)}
    <section data-memory-section="other">
      <SectionHead title={t("memory.section.other")} note={t("memory.sectionNote.other")} />
      <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")}>
        <li><button type="button" data-press="row" className={row} onClick={() => onGo({ kind: "tree" })}>
          <FolderTree className={icon} strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1"><span className="block text-[14px] font-medium">{t("memory.other.tree")}</span>
            <span className="block truncate text-[13px] text-muted-foreground">{o.other.folders.length ? formatList(o.other.folders.map((f) => `${f}/`)) : t("memory.other.treeNote")}</span>
            {o.other.files > 0 && <span className="block truncate text-[12px] text-muted-foreground">{t("memory.other.loose", { count: o.other.files })}</span>}</span>
          <ChevronRight className={icon} aria-hidden="true" /></button></li>
        {o.other.archived > 0 && <li><button type="button" data-press="row" className={row} onClick={() => onGo({ kind: "tree" })}>
          <Archive className={icon} strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1"><span className="block text-[14px] font-medium">{t("memory.other.archive")}</span>
            <span className="block text-[13px] text-muted-foreground">{t("memory.other.archived", { count: o.other.archived })}</span></span>
          <ChevronRight className={icon} aria-hidden="true" /></button></li>}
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

function CoreCard({ core, onOpen }: { core: NonNullable<WebMemoryOverview["you"]["core"]>; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  // Lines or size, whichever is nearer its budget (the prompt holds the core to both).
  const share = Math.min(1, Math.max(core.lines / Math.max(1, core.softLines), core.bytes / Math.max(1, core.softBytes)));
  const kb = (bytes: number) => formatNumber(bytes / 1024, { maximumFractionDigits: 1 });
  return <button type="button" data-press="card" onClick={() => onOpen(core.path)} data-memory-core
    className={cn(card, "block w-full min-w-0 px-5 py-4 text-left hover:bg-foreground/[0.03]")}>
    <span className="flex items-start gap-2"><span className="flex-1 font-serif text-[22px] leading-tight font-normal tracking-[-0.3px]">{t("memory.you.title", { agent })}</span>
      <span className="flex shrink-0 items-center gap-1 pt-1"><LoopBadges marks={core.marks} /></span></span>
    {core.preview.length > 0 && <p className="mt-1.5 mb-3 line-clamp-2 text-[13px] text-muted-foreground">{core.preview.map(plainLine).join(" ")}</p>}
    <div role="meter" aria-label={t("memory.you.budget")} aria-valuemin={0} aria-valuemax={core.softLines} aria-valuenow={core.lines}
      className="mt-3 h-1 overflow-hidden rounded-full bg-secondary"><div className={cn("h-full rounded-full", share >= 1 ? "bg-warn" : "bg-primary")} style={{ width: `${share * 100}%` }} /></div>
    <div className={cn(meta, "mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5")}>
      <span className="font-mono">{core.path}</span>
      <span>{t("memory.you.lines", { lines: core.lines, soft: core.softLines, size: kb(core.bytes), softSize: kb(core.softBytes) })}</span>
      <span className="ml-auto inline-flex items-center gap-1"><Lock className="size-3" aria-hidden="true" />{t("memory.you.private")}</span>
    </div>
  </button>;
}

/** A person's clock where they are, or why not. */
function LocalTime({ person }: { person: WebMemoryPerson }) {
  const { t } = useTranslation("study");
  if (person.timezoneInvalid) return <Badge variant="secondary" className="rounded-md bg-warn/15 font-normal text-warn">{t("memory.person.badTimezone")}</Badge>;
  if (!person.timezone) return null;
  const city = person.timezone.split("/").at(-1)!.replace(/_/g, " ");
  let time: string;
  try { time = formatDate(new Date(), { hour: "numeric", minute: "2-digit", timeZone: person.timezone }); } catch { return null; }
  return <Badge variant="secondary" className="rounded-md font-normal"><Clock aria-hidden="true" />{city} {time}</Badge>;
}

function Channels({ person }: { person: WebMemoryPerson }) {
  const { t } = useTranslation("study");
  if (!person.channels.length) return <span className={meta}>{t("memory.person.noChannels")}</span>;
  return <>{person.channels.map((channel) => <Badge key={channel} variant="outline" className="rounded-md font-normal">
    {channel === "telegram" || channel === "imessage" ? t(`memory.channel.${channel}`) : channel}</Badge>)}</>;
}

function Avatar({ name }: { name: string }) {
  return <span aria-hidden="true" className="grid size-[34px] shrink-0 place-items-center rounded-full bg-accent font-serif text-[14px] font-semibold">{Array.from(name)[0]?.toUpperCase()}</span>;
}

function PersonCard({ person, own, onOpen }: { person: WebMemoryPerson; own?: boolean; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  return <button type="button" data-press="card" data-memory-person={person.path} onClick={() => onOpen(person.path)}
    className={cn(card, "block w-full min-w-0 px-4 py-3.5 text-left hover:bg-foreground/[0.03]")}>
    <span className="flex min-w-0 items-center gap-2.5"><Avatar name={person.name} />
      <span className="min-w-0 flex-1"><span className="flex min-w-0 items-center gap-1.5"><span className="truncate text-[14px] font-semibold">{person.name}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1"><LoopBadges marks={person.marks} /></span></span>
        <span className={cn(meta, "flex min-w-0 gap-3")}>{person.aliases.length > 0 && <span className="truncate">{person.aliases.join(" · ")}</span>}
          {own && <span className="shrink-0">{t("memory.you.ownCard")}</span>}</span></span></span>
    {!own && <span className="my-2 block min-h-[1lh] truncate text-[13px] text-muted-foreground">{person.excerpt}</span>}
    <span className={cn("flex flex-wrap items-center gap-1.5", own && "mt-3")}><LocalTime person={person} /><Channels person={person} /></span>
  </button>;
}

function PeopleGrid({ people, onOpen, scroll }: { people: WebMemoryPerson[]; onOpen: (path: string) => void; scroll?: boolean }) {
  return <div className={cn("grid grid-cols-3 gap-3 max-[800px]:grid-cols-2",
    scroll ? "max-phone:-mx-4 max-phone:flex max-phone:snap-x max-phone:scroll-px-4 max-phone:overflow-x-auto max-phone:px-4 max-phone:pb-1 max-phone:[scrollbar-width:none] max-phone:[&>*]:w-[78%] max-phone:[&>*]:shrink-0 max-phone:[&>*]:snap-start"
      : "max-phone:grid-cols-1")}>
    {people.map((person) => <PersonCard key={person.path} person={person} onOpen={onOpen} />)}
  </div>;
}

function Marks({ problem, marks, children }: { problem?: boolean; marks?: WebMemoryMarks; children?: ReactNode }) {
  const { t } = useTranslation("study");
  return <span className="flex shrink-0 items-center gap-1.5 max-phone:flex-col max-phone:items-end">
    <span className="flex items-center gap-1.5"><LoopBadges marks={marks} />
      {problem && <Badge variant="outline" className="rounded-md font-normal">{t("memory.noDescriptionShort")}</Badge>}</span>
    {children}
  </span>;
}

const changedTint = "rounded-md border-transparent bg-changed/[0.14] font-normal text-changed";
const checkTint = "rounded-md border-transparent bg-warn/[0.16] font-normal text-warn";

/** The loop's marks on a list item: findings still to handle, and a change in the last 7 days. */
function LoopBadges({ marks }: { marks?: WebMemoryMarks }) {
  const { t } = useTranslation("study");
  if (!marks) return null;
  return <>
    {marks.openChecks > 0 && <Badge variant="outline" className={checkTint} data-memory-mark="check">
      <TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checks", { count: marks.openChecks })}</Badge>}
    {marks.changedAt !== undefined && <Badge variant="outline" className={changedTint} data-memory-mark="changed">{t("memory.mark.changed")}</Badge>}
  </>;
}

/** The loop at a glance, over public files only; findings open the list. */
function LoopStrip({ loop, onFindings }: { loop: WebMemoryLoop; onFindings: () => void }) {
  const { t } = useTranslation("study");
  const toHandle = loop.open + loop.waitingOwner;
  return <div className={cn(card, "mb-6 flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5 text-[13px]")} data-memory-loop>
    <span className="inline-flex items-center gap-1.5 font-medium text-primary"><ShieldCheck className="size-4" strokeWidth={1.75} aria-hidden="true" />{t("memory.loop.title")}</span>
    <span>{t("memory.loop.checked", { count: loop.checked })}{loop.waiting > 0 && <span className={meta}> · {t("memory.loop.waiting", { count: loop.waiting })}</span>}</span>
    {toHandle > 0 && <span className="font-medium text-warn">{t("memory.loop.open", { count: toHandle })}</span>}
    <span>{t("memory.loop.changedToday", { count: loop.changedToday })}</span>
    <span className={meta}>{[
      ...(loop.noDescription > 0 ? [t("memory.loop.noDescription", { count: loop.noDescription })] : []),
      ...(loop.outside > 0 ? [t("memory.loop.outside", { count: loop.outside })] : []),
      loop.lastRunAt ? t("memory.loop.lastRun", { when: formatWhen(loop.lastRunAt) }) : t("memory.loop.noRun"),
      t("memory.loop.publicOnly"),
    ].join(" · ")}</span>
    <button type="button" onClick={onFindings} className="ml-auto inline-flex items-center gap-0.5 text-[12px] text-primary hover:underline">
      {t("memory.loop.allFindings")}<ChevronRight className="size-3" aria-hidden="true" /></button>
  </div>;
}

/** Set when a finding is opened from the list: the reader scrolls to its lines. */
let pendingCheck: number | null = null;

/** Every finding still to handle, by file: lens, status, when. Never why. */
function ChecksView({ reload, onOpen }: { reload: number; onOpen: (path: string, id: number) => void }) {
  const { t } = useTranslation("study");
  const [list] = useResource<WebMemoryChecks>("/memory/checks", reload);
  const byFile = useMemo(() => {
    const out = new Map<string, WebMemoryChecks["checks"]>();
    if (list.state === "ready") for (const c of list.value.checks) out.set(c.path, [...(out.get(c.path) ?? []), c]);
    return [...out];
  }, [list]);
  return <Status resource={list} empty={list.state === "ready" && byFile.length === 0 ? <Empty icon={<ShieldCheck strokeWidth={1.75} />}>{t("memory.loop.noFindings")}</Empty> : undefined}>
    <p className={cn(meta, "mt-0 mb-3")}>{t("memory.loop.findingsNote")} {t("memory.loop.publicOnly")}</p>
    {list.state === "ready" && list.value.truncated && <p className={cn(meta, "mt-0 mb-2")}>{t("memory.loop.truncated")}</p>}
    <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")} data-memory-checks>
      {byFile.map(([path, checks]) => <li key={path} className="px-4 py-3">
        <span className="block truncate font-mono text-[13px] font-medium" title={path}>{path}</span>
        <ul className="m-0 mt-1.5 list-none space-y-1 p-0">{checks.map((c) => <li key={c.id}>
          <button type="button" data-press="row" onClick={() => onOpen(c.path, c.id)} className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px] hover:bg-foreground/[0.06]">
            <Badge variant="outline" className={checkTint}><TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checkLens", { lens: t(`memory.lens.${lensKey(c.lens)}`) })}</Badge>
            <span>{t(`memory.verdict.${c.verdict}`)} · {t(`memory.status.${c.status}`)}</span>
            <span className={cn(meta, "ml-auto")}>{formatWhen(c.createdAt)}</span>
            <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </button></li>)}</ul>
      </li>)}
    </ul>
  </Status>;
}
const LENSES = ["evidence", "temporal", "preservation", "placement"] as const;
/** A lens this page has words for, else "other" (a later daemon may add one). */
const lensKey = (lens: string): (typeof LENSES)[number] | "other" => (LENSES as readonly string[]).includes(lens) ? lens as (typeof LENSES)[number] : "other";

function FileList({ files, onOpen, when, current }: { files: WebMemoryFileCard[]; onOpen: (path: string) => void; when: (ms: number) => string; current?: string }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  return <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")} data-memory-files>
    {files.map((file) => <li key={file.path}><button type="button" data-press="row" onClick={() => onOpen(file.path)} aria-current={current === file.path ? "true" : undefined}
      className={cn(row, current === file.path && "bg-foreground/[0.06]")}>
      <FileText className={icon} strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1"><span className="block truncate font-mono text-[13px]">{basename(file.path)}</span>
        <span className={cn("line-clamp-2 block text-[13px] text-muted-foreground", !file.description && "italic")}>{file.description ?? t("memory.noDescription", { agent })}</span></span>
      <Marks problem={!file.description} marks={file.marks}><span className={meta}>{when(file.modifiedAt)}</span></Marks>
    </button></li>)}
  </ul>;
}

function FolderList({ folders, onGo, when }: { folders: WebMemoryOverview["folders"]; onGo: (view: View) => void; when: (ms: number) => string }) {
  const { t } = useTranslation("study");
  const agent = useAgentName();
  return <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")}>
    {folders.map((folder) => <li key={folder.path}><button type="button" data-press="row" onClick={() => onGo({ kind: "folder", path: folder.path, section: "folders" })} className={row}>
      <Folder className={icon} strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1"><span className="font-mono text-[13px]">{folder.path}/</span> <span className={meta}>{t("memory.files", { count: folder.files })}</span>
        <span className={cn("line-clamp-2 block text-[13px] text-muted-foreground", !folder.description && "italic")}>{folder.description ?? t("memory.noDescription", { agent })}</span></span>
      <Marks problem={!folder.description} marks={folder.marks}><span className={meta}>{when(folder.modifiedAt)}</span></Marks>
    </button></li>)}
  </ul>;
}

function GroupList({ groups, onGo, when }: { groups: WebMemoryGroup[]; onGo: (view: View) => void; when: (ms: number) => string }) {
  const { t } = useTranslation("study");
  return <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")}>
    {groups.map((group) => <li key={group.dir}><button type="button" data-press="row" onClick={() => onGo({ kind: "folder", path: `groups/${group.dir}`, section: "groups" })} className={row}>
      <MessageCircle className={icon} strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className={cn("text-[14px] font-medium", !group.title && "text-muted-foreground")}>{group.title ?? t("memory.group.noConversation")}</span>{" "}
        <span className={meta}>{group.channel ? t("memory.group.meta", { channel: group.channel === "telegram" || group.channel === "imessage" ? t(`memory.channel.${group.channel}`) : group.channel, files: t("memory.files", { count: group.files }) }) : t("memory.files", { count: group.files })}</span>
        <span className="block truncate font-mono text-[11px] text-muted-foreground" title={`groups/${group.dir}`}>groups/{shortDir(group.dir)}</span></span>
      <Marks marks={group.marks}><span className={meta}>{when(group.modifiedAt)}</span></Marks>
    </button></li>)}
  </ul>;
}

/** A group folder's name is its session key's file stem: long; shown with its middle cut. */
function shortDir(dir: string): string {
  return dir.length > 28 ? `${dir.slice(0, 18)}…${dir.slice(-6)}` : dir;
}

function SectionAll({ section, overview, onOpen, onGo }: { section: Section; overview: WebMemoryOverview; onOpen: (path: string) => void; onGo: (view: View) => void }) {
  const when = useShortWhen();
  if (section === "people") return <PeopleGrid people={overview.people} onOpen={onOpen} />;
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
    {first && <div className="space-y-4" data-memory-folder={path}>
      <div className={cn(card, "px-5 py-4")}>
        <h2 className="m-0 flex flex-wrap items-baseline gap-x-2 text-[15px] font-medium">
          {title ? <>{title.title ?? t("memory.group.noConversation")} <span className="font-mono text-[11px] font-normal text-muted-foreground">{path}</span></>
            : <span className="font-mono text-[14px]">{path}/</span>}
          <span className={meta}>{t("memory.files", { count: first.total })}</span></h2>
        {!group && <p className={cn("mt-1 mb-0 text-[13px] text-muted-foreground", !first.description && "italic")}>{first.description ?? t("memory.noDescription", { agent })}</p>}
        {(first.truncated) && <p className={cn(meta, "mt-1 mb-0")}>{t("memory.partial")}</p>}
      </div>
      {first.folders.length > 0 && <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")} aria-label={t("memory.subfolders")}>
        {first.folders.map((folder) => <li key={folder.path}><button type="button" data-press="row" className={row} onClick={() => onFolder(folder.path)}>
          <Folder className={icon} strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1"><span className="font-mono text-[13px]">{basename(folder.path)}/</span> <span className={meta}>{t("memory.files", { count: folder.files })}</span></span>
          {folder.modifiedAt > 0 && <span className={meta}>{when(folder.modifiedAt)}</span>}</button></li>)}
      </ul>}
      {months.map((m) => <div key={m.month || "all"}>
        {m.month && <h3 className={cn(meta, "mt-2 mb-1.5 font-mono")}>{m.month}</h3>}
        {m.files.length > 0 && <FileList files={m.files} onOpen={onOpen} when={when} />}
      </div>)}
      {failed && <p className={cn(meta, "m-0 flex items-center gap-2")} role="status">{t("memory.staleFolder")}
        <button type="button" data-press="control" onClick={retry} className="text-primary hover:underline">{t("memory.retry")}</button></p>}
      {last?.nextCursor && !failed && <button type="button" data-press="control" onClick={more} disabled={page.state === "loading" || syncing}
        className="mx-auto block rounded-lg px-3 py-1.5 text-[13px] text-primary hover:bg-foreground/[0.06]">{t("memory.showMore")}</button>}
    </div>}
  </Status>;
}

/** Every public file, as the folders hold them (the page before sections): what fits no section is found here. */
function TreeView({ reload, onOpen }: { reload: number; onOpen: (path: string) => void }) {
  const { t } = useTranslation("study");
  const [tree] = useResource<WebMemoryTree>("/memory/tree", reload);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const entries = tree.state === "ready" ? tree.value.entries : [];
  const visible = entries.filter((entry) => !entry.path.split("/").slice(0, -1).some((_, i, parts) => collapsed.has(parts.slice(0, i + 1).join("/"))));
  return <Status resource={tree}>
    <ul className={cn(card, "m-0 list-none p-2")} data-memory-tree>{visible.map((entry) => {
      const depth = entry.path.split("/").length - 1;
      const isOpen = !collapsed.has(entry.path);
      return <li key={entry.path}><button type="button" data-press="row" style={{ paddingLeft: 10 + depth * 14 }} aria-expanded={entry.kind === "directory" ? isOpen : undefined}
        onClick={() => entry.kind === "file" ? onOpen(entry.path) : setCollapsed((old) => { const next = new Set(old); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path); return next; })}
        className="flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-[13px] hover:bg-foreground/[0.06]">
        {entry.kind === "directory" ? <><ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} /><Folder className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} /></>
          : <FileText className="ml-5 size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />}
        <span className="min-w-0 truncate" title={basename(entry.path)}>{basename(entry.path)}</span></button></li>;
    })}</ul>
    {tree.state === "ready" && tree.value.truncated && <p className={cn(meta, "m-2")}>{t("memory.treeTruncated")}</p>}
  </Status>;
}

/** Literal search (journals left out, as before), the hits grouped by section. */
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
  return <Status resource={search} empty={search.state === "ready" && !search.value.results.length ? <p className="m-2 text-[13px] text-muted-foreground">{t("memory.noMatches")}</p> : undefined}>
    <div data-memory-search className="[&>section+section]:mt-6">{order.filter((s) => groups.has(s)).map((section) => <section key={section}>
      <SectionHead title={t(SECTION_KEYS[section])} />
      <ul className={cn(card, "m-0 list-none divide-y overflow-hidden p-0")}>{groups.get(section)!.map((hit, i) => <li key={`${hit.path}:${hit.line}:${i}`}>
        <button type="button" data-press="row" onClick={() => onOpen(hit.path)} className={cn(row, "block")}>
          <span className={cn(meta, "block truncate font-mono")} title={hit.path}>{hit.path}:{hit.line}</span>
          <span className="block truncate text-[13px]">{hit.text}</span></button></li>)}</ul>
    </section>)}
    {search.state === "ready" && search.value.truncated && <p className={cn(meta, "m-2")}>{t("memory.searchTruncated")}</p>}</div>
  </Status>;
}

/** The rest of a file's section beside it: compact rows, the open one marked. */
function SideList({ files, onOpen, when, current, more }: { files: WebMemoryFileCard[]; onOpen: (path: string) => void; when: (ms: number) => string; current: string; more?: () => void }) {
  const { t } = useTranslation("study");
  return <ul className={cn(card, "m-0 list-none space-y-0.5 p-1.5")}>
    {files.map((file) => <li key={file.path}><button type="button" data-press="row" onClick={() => onOpen(file.path)} aria-current={current === file.path ? "true" : undefined}
      className={cn("block w-full rounded-lg px-2.5 py-2 text-left hover:bg-foreground/[0.06]", current === file.path && "bg-foreground/[0.08]")}>
      <span className="flex min-w-0 items-baseline gap-2"><span className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium">{basename(file.path)}</span>
        {file.marks && file.marks.openChecks > 0 && <Badge variant="outline" className={cn(checkTint, "px-1.5")}><span aria-hidden="true">{file.marks.openChecks}</span><span className="sr-only">{t("memory.mark.checks", { count: file.marks.openChecks })}</span></Badge>}
        <span className={cn(meta, "shrink-0")}>{when(file.modifiedAt)}</span></span>
      <span className={cn("mt-0.5 line-clamp-2 block text-[12px] leading-[1.45] text-muted-foreground", !file.description && "italic")}>{file.description ?? t("memory.noDescriptionShort")}</span>
    </button></li>)}
    {more && <li><button type="button" onClick={more} className="block w-full rounded-lg px-2.5 py-1.5 text-left text-[12px] text-primary hover:bg-foreground/[0.06]">{t("memory.all")}</button></li>}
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

/** Frontmatter lines the reader does not show otherwise: not the description (shown above), not a people record's own fields (handles never). */
export function otherFields(fields: string[], person: boolean): string[] {
  // Handles never, in any file; a people record's own fields are on its card.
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
  const section: Section = shown?.path === path && shown.category ? SECTION_OF[shown.category] ?? "other" : sectionOf(path, overview);
  const parent = parentOf(path);
  const listsFolder = (section === "folders" || section === "groups" || section === "journals") && parent !== "";
  const [siblings] = useResource<WebMemoryFolderPage>(listsFolder ? `/memory/folder?path=${encodeURIComponent(parent)}` : null, reload);
  let side: ReactNode = null;
  if (section === "topics" && overview) side = <SideList files={overview.topics} onOpen={onOpen} when={when} current={path} />;
  else if (section === "people" && overview) side = <ul className="m-0 list-none space-y-2 p-0">{overview.people.map((p) => <li key={p.path}><PersonCard person={p} onOpen={onOpen} /></li>)}</ul>;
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
    <div className={cn("grid items-start gap-5", side ? "grid-cols-[260px_minmax(0,1fr)] max-[900px]:grid-cols-1" : "grid-cols-1")}>
      {side && <aside className="max-h-[calc(100dvh-220px)] overflow-y-auto rounded-xl [scrollbar-width:thin] max-[900px]:hidden" data-memory-side>{side}</aside>}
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
  return <div role="note" className="mb-4 flex gap-2.5 rounded-xl bg-warn/[0.1] px-4 py-3 text-[13px]" data-memory-banner>
    <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
    <div className="min-w-0">
      <p className="m-0"><span className="font-medium">{t("memory.mark.banner", { count: checks.length, lenses })}</span>{" "}
        <span className="text-muted-foreground">{t("memory.mark.bannerMeta", { when: formatWhen(latest.createdAt), status: statuses })}</span></p>
      <p className="m-0 mt-0.5 text-muted-foreground">{t("memory.mark.bannerNote", { agent })}{unplaced > 0 && <> {t("memory.mark.noLine")}</>}</p>
    </div>
  </div>;
}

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
  return <article ref={article} className={cn(card, "min-w-0 px-7 py-6 transition-opacity duration-150 max-phone:px-5", dim && "opacity-60")} aria-label={file.path} aria-busy={dim || undefined} data-memory-file={file.path}>
    <div className="mb-3.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b pb-3">
      <h2 className="m-0 font-mono text-[13px] font-medium [overflow-wrap:anywhere]">{file.path}</h2>
      {changedLines > 0 && <Badge variant="outline" className={changedTint}>{t("memory.mark.changedLines", { count: changedLines })}</Badge>}
      {checks.length > 0 && <Badge variant="outline" className={checkTint}><TriangleAlert className="size-3" aria-hidden="true" />{t("memory.mark.checks", { count: checks.length })}</Badge>}
      <span className={cn(meta, "ml-auto")}>{t("memory.updated", { when: formatWhen(file.modifiedAt) })}</span></div>
    {file.description && <p className="mt-0 mb-3.5 text-[13px] text-muted-foreground">{file.description}</p>}
    {checks.length > 0 && <CheckBanner checks={checks} />}
    {person && <dl className="mt-0 mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]" data-memory-person-fields>
      <dt className="text-muted-foreground">{t("memory.person.name")}</dt><dd className="m-0 font-medium">{person.name}</dd>
      {person.aliases.length > 0 && <><dt className="text-muted-foreground">{t("memory.person.aliases")}</dt><dd className="m-0">{person.aliases.join(" · ")}</dd></>}
      {person.timezone && <><dt className="text-muted-foreground">{t("memory.person.timezone")}</dt><dd className="m-0 flex flex-wrap items-center gap-1.5"><span className="font-mono text-[12px]">{person.timezone}</span><LocalTime person={person} /></dd></>}
      <dt className="text-muted-foreground">{t("memory.person.channels")}</dt><dd className="m-0 flex flex-wrap items-center gap-1.5"><Channels person={person} /></dd>
    </dl>}
    {extra.length > 0 && <details className="mt-0 mb-3 text-[12px]" data-memory-fields>
      <summary className="cursor-pointer text-muted-foreground">{t("memory.otherFields", { count: extra.length })}</summary>
      <pre className="mt-1.5 mb-0 overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-[12px] leading-[1.6]">{extra.join("\n")}</pre>
    </details>}
    {file.hiddenLines > 0 && <p className={cn(meta, "mt-0 mb-3 flex items-center gap-1.5")}><Lock className="size-3" />{t("memory.hiddenLines", { count: file.hiddenLines })}</p>}
    <div className="markdown"><MemoryText lines={lines} offset={offset}>{body}</MemoryText></div>
    {lines.length > 0 && <div className={cn(meta, "mt-5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-3")} data-memory-legend>
      {lines.some((l) => l.kind === "changed") && <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-changed/[0.3]" aria-hidden="true" />{t("memory.mark.legendChanged")}</span>}
      {lines.some((l) => l.kind === "check") && <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-warn/[0.3]" aria-hidden="true" />{t("memory.mark.legendCheck")}</span>}
    </div>}
  </article>;
}
