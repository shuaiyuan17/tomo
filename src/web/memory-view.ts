import { stat } from "node:fs/promises";
import { MemoryReadError, type MemoryReader, type MemoryScan } from "../workspace/memory-reader.js";
import {
  coreSize, descriptionProblem, isArchiveMemoryPath, isCoreMemoryPath, isIncomingMemoryPath, isJournalMemoryPath, isPeopleMemoryPath,
  MEMORY_SOFT_KB, MEMORY_SOFT_LINES, parseDescription,
} from "../workspace/memory-index.js";
import { findPersonByName, parsePersonFile, type PersonRecord } from "../people.js";
import { isValidTimeZone } from "../timezone.js";
import { onDiskOf, type PublicMemoryMarks, type PublicPathMarks } from "../memory/public-marks.js";
import type {
  WebMemoryCategory, WebMemoryChecks, WebMemoryFile, WebMemoryFileCard, WebMemoryFolder, WebMemoryFolderPage, WebMemoryGroup, WebMemoryMarks, WebMemoryOverview, WebMemoryPerson,
} from "./protocol.js";

/** Add one file's loop marks to an item's (a file's own, or a group's or folder's over its files). */
function addMarks(into: { marks?: WebMemoryMarks } | undefined, marks: PublicPathMarks | undefined): void {
  if (!into || !marks || (!marks.changedAt && marks.openChecks === 0)) return;
  const m = into.marks ??= { openChecks: 0 };
  m.openChecks += marks.openChecks;
  if (marks.changedAt) m.changedAt = Math.max(m.changedAt ?? 0, marks.changedAt);
}

/**
 * The Study's Memory page, in sections (`docs/web-ui.md`). Everything goes
 * through {@link MemoryReader}, so `memory/private/` is never listed, read or
 * counted. `categoryOf` decides, first match wins; one that cannot decide lets
 * the file fall through, never fails the page.
 */

/** Who the owner is, and which conversation saves into which group folder. */
export interface MemoryViewContext {
  /** `owner.name` and `owner.displayName`: the people record either names is the owner's. */
  ownerNames: string[];
  /** Group folder name (under groups/) → its conversation; read only when an overview needs it. */
  groups(): Map<string, { title?: string; channel: string; sessionId: string }>;
}

/** Bounds on what one overview reads beyond the scan: files, bytes, time. */
interface MemoryViewLimits { files: number; bytes: number; ms: number }
const OVERVIEW_LIMITS: MemoryViewLimits = { files: 800, bytes: 8 * 1024 * 1024, ms: 1500 };
const FOLDER_PAGE = 100;
const PERSON_BYTES = 64 * 1024;
const JOURNAL_RECENT = 8;
const PREVIEW_LINES = 3;
const CLIP = 200;
const DATED = /^\d{4}-\d{2}-\d{2}/;

const lower = (part: string) => part.toLowerCase();
const digits = (text: string) => text.replace(/\D/g, "");
const basename = (path: string) => path.split("/").at(-1)!;
/** A path's first segment: `a` of `a/b`, the whole of a path without a slash. */
const topOf = (path: string) => {
  const slash = path.indexOf("/");
  return slash === -1 ? path : path.slice(0, slash);
};
const clip = (text: string) => Array.from(text).length > CLIP ? Array.from(text).slice(0, CLIP - 1).join("") + "…" : text;

/** What of one line is read for its words: far more than a card shows, and little enough that unmatched marks cost nothing. */
const LINE_READ = 2_000;
/**
 * Emphasis marks round words, never the `*` or `_` of a sum, a name or a path: `2**10`, `*.png`,
 * `snake_case`, `__init__.py` and `src/__tests__/x` stay as written.
 */
const STRONG = /(?:(?<![A-Za-z0-9*])\*\*|(?<=[A-Za-z0-9])\*\*(?![A-Za-z0-9]))(?=\S)(.+?)(?<=\S)\*\*|~~(?=\S)(.+?)(?<=\S)~~|(?<![\p{L}\p{N}_/])__(?=\S)(.+?)(?<=\S)__(?!\.?[\p{L}\p{N}_]|\/)/gu;
const SOFT = /(?<![\p{L}\p{N}*])\*(?![\s./*])([^*]+?)(?<=\S)\*(?![\p{L}\p{N}*])|(?<![\p{L}\p{N}_/])_(?=[^\s_])([^_]+?)(?<=\S)_(?!\.?[\p{L}\p{N}_]|\/)/gu;
/**
 * One markdown line as the plain words a card shows: no list marker, task box or quote mark, a link or a
 * picture by its text, emphasis without its marks, code without its backticks (and left as written).
 */
function plainWords(line: string): string {
  const code: string[] = [];
  // Code is set aside first, so a mark round it goes and a mark in it stays.
  let words = line.slice(0, LINE_READ).replace(/[\uE000\uE001]/g, "").replace(/`([^`]+)`/g, (_all, held: string) => `\uE000${code.push(held) - 1}\uE001`)
    .replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  const inner = (_all: string, ...held: unknown[]) => held.slice(0, 3).find((part): part is string => typeof part === "string") ?? "";
  // Twice: `***both***` is one mark inside another.
  for (let i = 0; i < 2; i++) words = words.replace(STRONG, inner).replace(SOFT, inner);
  return words.replace(/\uE000(\d+)\uE001/g, (_all, i: string) => code[Number(i)] ?? "").trim();
}
/** The first `count` lines that still say something as plain words; the rest of a long file is not read for them. */
function firstWords(lines: string[], count: number, keep: (words: string) => boolean = () => true): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (out.length === count) break;
    const words = plainWords(line);
    if (words && keep(words)) out.push(words);
  }
  return out;
}

/** A top-level folder that is a section of its own (or not memory notes), never a "folder". */
function isReservedTop(name: string): boolean {
  const folded = lower(name);
  return folded === "groups" || folded === "people" || folded === "journal" || folded === "archive" || isIncomingMemoryPath(name);
}

/** The page's section for a public path. `person`: the path parses as a people record; `ownerPath`: the owner's record. */
export function categoryOf(path: string, opts: { person?: boolean; ownerPath?: string } = {}): WebMemoryCategory {
  const parts = path.split("/");
  if (isCoreMemoryPath(path) && parts.length === 1) return "you";
  if (opts.ownerPath !== undefined && path === opts.ownerPath) return "you";
  if (parts.length >= 3 && lower(topOf(path)) === "groups") return "group";
  if (parts.length === 2 && isPeopleMemoryPath(path) && opts.person) return "person";
  if (isJournalMemoryPath(path)) return "journal";
  if (isArchiveMemoryPath(path)) return "archive";
  if (parts.length === 1) return isIncomingMemoryPath(path) ? "other" : "topic";
  if (!isReservedTop(topOf(path))) return "folder";
  return "other";
}

/** A people record as the page shows it: which channels it is bound on, never the handles. */
function personCard(record: PersonRecord, path: string, modifiedAt: number): WebMemoryPerson {
  // The first line of prose, as plain words: headings skipped, and never a
  // line that repeats one of the record's handles, as written or once its marks
  // are gone (the card says only which channels it is bound on). A phone number
  // is known by its last ten digits, with or without the country code.
  const handles = Object.values(record.handles).flatMap((value) => [lower(value.trim()), digits(value).slice(-10)]).filter(Boolean);
  // A short handle (`telegram: 99`) only as a word of its own, or every line with a "9" would go.
  const holdsHandle = (line: string) => handles.some((h) => h.length < 3
    ? new RegExp(`(?:^|[^\\p{L}\\p{N}])${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^\\p{L}\\p{N}])`, "u").test(lower(line))
    : lower(line).includes(h) || (/^\d+$/.test(h) && digits(line).includes(h)));
  // A line that only lists the names the card already shows beside the name says nothing new.
  const known = new Set([record.name, ...record.aliases].map((name) => lower(name.trim())));
  const onlyNames = (line: string) => {
    const names = line.replace(/^(?:a\.?k\.?a\.?|also known as|又名|别名|也叫)\s*[:：]?\s*/i, "").split(/[/／,，、;；|·]|\s+(?:and|or)\s+/i)
      .map((name) => lower(name.replace(/^[\s"'“”‘’(（]+|[\s"'“”‘’)）.。!！]+$/g, ""))).filter(Boolean);
    return names.length > 0 && names.every((name) => known.has(name));
  };
  const [excerpt] = firstWords(record.notes.split("\n").filter((line) => !/^\s*#/.test(line) && !holdsHandle(line)), 1,
    (words) => !holdsHandle(words) && !onlyNames(words));
  return {
    path, name: record.name, aliases: record.aliases,
    ...(record.timezone ? { timezone: record.timezone } : {}),
    ...(record.timezone && !isValidTimeZone(record.timezone) ? { timezoneInvalid: true as const } : {}),
    channels: Object.keys(record.handles).sort(),
    ...(excerpt ? { excerpt: clip(excerpt) } : {}),
    modifiedAt,
  };
}

/** No size: it would tell how long the lines withheld into private/ are. */
function fileCard(file: MemoryScan["files"][number], read: { content: string } | undefined): WebMemoryFileCard {
  if (!read) return { path: file.path, modifiedAt: file.modifiedAt };
  const description = parseDescription(read.content);
  const problem = descriptionProblem(read.content);
  return { path: file.path, ...(description ? { description: clip(description) } : {}), ...(problem ? { descriptionProblem: problem } : {}), modifiedAt: file.modifiedAt };
}

/** Its first lines worth showing: past the frontmatter, not headings, not blank. */
function previewOf(content: string): string[] {
  let lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() === "---") {
    const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (close > 0) lines = lines.slice(close + 1);
  }
  return firstWords(lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !/^[-*_]{3,}$/.test(line)), PREVIEW_LINES).map(clip);
}

function isDated(names: string[]): boolean {
  const notes = names.filter((name) => lower(name) !== "readme.md");
  return notes.length > 0 && notes.filter((name) => DATED.test(name)).length * 2 >= notes.length;
}

const isReadme = (path: string) => lower(basename(path)) === "readme.md";

type ScannedFile = MemoryScan["files"][number];
type PeopleRecords = Map<string, { record: PersonRecord; modifiedAt: number }>;
type MarkOf = (path: string) => PublicPathMarks | undefined;
interface PageCards { files: WebMemoryFileCard[]; truncated: boolean }
interface SubfolderCounts { folders: WebMemoryFolderPage["folders"]; truncated: boolean }
type OverviewFolder = WebMemoryFolder & { names: string[]; readme?: ScannedFile };
type CoreCard = NonNullable<WebMemoryOverview["you"]["core"]>;

/** What sorting a file needs to know: the people records, which one is the owner's, the group names, the marks. */
interface SectionContext {
  people: PeopleRecords;
  ownerPath: string | undefined;
  groupNames: ReturnType<MemoryViewContext["groups"]>;
  markOf: MarkOf;
}

/** The overview's sections as the scan's files fall into them, one file at a time; topics and folder READMEs are read after. */
class OverviewSections {
  /** The owner's own people record, as a card. */
  person: WebMemoryPerson | undefined;
  readonly people: WebMemoryPerson[] = [];
  readonly topics: ScannedFile[] = [];
  readonly folders = new Map<string, OverviewFolder>();
  readonly groups = new Map<string, WebMemoryGroup>();
  readonly journals = new Map<string, string[]>();
  readonly otherFolders = new Set<string>();
  otherFiles = 0;
  archived = 0;

  /** `dirs`: every top-level folder is listed, even one with no notes yet. */
  constructor(private readonly ctx: SectionContext, dirs: readonly string[]) {
    for (const dir of dirs) {
      if (!dir.includes("/") && !isReservedTop(dir)) this.folders.set(dir, { path: dir, files: 0, modifiedAt: 0, dated: false, names: [] });
    }
  }

  add(file: ScannedFile): void {
    const { people, markOf } = this.ctx;
    const parts = file.path.split("/");
    switch (categoryOf(file.path, { person: people.has(file.path), ownerPath: this.ctx.ownerPath })) {
      case "you": {
        // A second core in another case (a case-sensitive disk) is a topic; the owner's record is its card.
        const p = people.get(file.path);
        if (p) { this.person = personCard(p.record, file.path, p.modifiedAt); addMarks(this.person, markOf(file.path)); }
        else this.topics.push(file);
        break;
      }
      case "person": {
        const p = people.get(file.path)!;
        const card = personCard(p.record, file.path, p.modifiedAt);
        addMarks(card, markOf(file.path));
        this.people.push(card);
        break;
      }
      case "group": this.addToGroup(file, parts[1]); break;
      case "topic": this.topics.push(file); break;
      case "folder": this.addToFolder(file, parts); break;
      case "journal": {
        const at = parts.findIndex((part, i) => i < parts.length - 1 && lower(part) === "journal");
        const dir = parts.slice(0, at + 1).join("/");
        const list = this.journals.get(dir);
        if (list) list.push(file.path); else this.journals.set(dir, [file.path]);
        break;
      }
      case "archive": this.archived++; break;
      default: this.otherFiles++; if (parts.length > 1) this.otherFolders.add(topOf(file.path)); break;
    }
  }

  private addToGroup(file: ScannedFile, dir: string | undefined): void {
    if (dir === undefined) return;
    const group = this.groups.get(dir) ?? { dir, ...conversationOf(this.ctx.groupNames, dir), files: 0, modifiedAt: 0 };
    group.files++; group.modifiedAt = Math.max(group.modifiedAt, file.modifiedAt);
    addMarks(group, this.ctx.markOf(file.path));
    this.groups.set(dir, group);
  }

  private addToFolder(file: ScannedFile, parts: string[]): void {
    const top = topOf(file.path);
    const folder = this.folders.get(top) ?? { path: top, files: 0, modifiedAt: 0, dated: false, names: [] };
    const name = parts[1];
    if (parts.length === 2 && name !== undefined) {
      if (isReadme(file.path)) folder.readme = file;
      else folder.names.push(name);
    }
    if (!(parts.length === 2 && isReadme(file.path))) folder.files++;
    folder.modifiedAt = Math.max(folder.modifiedAt, file.modifiedAt);
    addMarks(folder, this.ctx.markOf(file.path));
    this.folders.set(top, folder);
  }
}

/** The page's lists from the sorted sections and the topic cards read for them, each in the order the page shows it. */
function overviewLists(s: OverviewSections, topics: WebMemoryFileCard[]): Pick<WebMemoryOverview, "people" | "groups" | "topics" | "folders" | "journals" | "other"> {
  return {
    people: s.people.sort((a, b) => a.name.localeCompare(b.name)),
    groups: [...s.groups.values()].sort((a, b) => b.modifiedAt - a.modifiedAt),
    topics: topics.sort((a, b) => b.modifiedAt - a.modifiedAt),
    // A folder with no notes at all (pictures only) is not one the page lists.
    folders: [...s.folders.values()].filter((f) => f.files > 0 || f.description)
      .map(({ path, description, files, modifiedAt, dated, marks }) => ({ path, ...(description ? { description } : {}), files, modifiedAt, dated, ...(marks ? { marks } : {}) }))
      .sort((a, b) => b.modifiedAt - a.modifiedAt),
    journals: [...s.journals.entries()].map(([path, files]) => {
      const sorted = files.sort((a, b) => basename(b).localeCompare(basename(a)));
      return { path, files: files.length, ...(sorted[0] ? { latest: sorted[0] } : {}), recent: sorted.slice(0, JOURNAL_RECENT) };
    }).sort((a, b) => a.path.localeCompare(b.path)),
    other: { files: s.otherFiles, folders: [...s.otherFolders].sort(), archived: s.archived },
  };
}

export class MemoryView {
  /** `marks`: the loop's only way to the web, with no text and nothing about private/. */
  constructor(private readonly reader: MemoryReader, private readonly context: () => MemoryViewContext, private readonly limits = OVERVIEW_LIMITS,
    private readonly marks?: PublicMemoryMarks) {}

  /** The public people records (`people/*.md` with a name), each by its path. */
  private async people(files: MemoryScan["files"], budget: ReadBudget, report?: ReadBudget): Promise<Map<string, { record: PersonRecord; modifiedAt: number }>> {
    const people = new Map<string, { record: PersonRecord; modifiedAt: number }>();
    for (const file of files) {
      if (file.path.split("/").length !== 2 || !isPeopleMemoryPath(file.path)) continue;
      // A people record is at most 64 KB where the registry reads it (people.ts); its frontmatter comes first.
      const read = await budget.head(this.reader, file.path, PERSON_BYTES);
      if (!read) { budget.missed = true; if (report) report.missed = true; continue; }
      const record = parsePersonFile(read.content, file.path, false);
      if (record) people.set(file.path, { record, modifiedAt: read.modifiedAt });
    }
    return people;
  }

  private ownerPath(people: Map<string, { record: PersonRecord }>): string | undefined {
    const records = [...people.values()].map((p) => p.record);
    for (const name of this.context().ownerNames) {
      const found = name ? findPersonByName(records, name) : undefined;
      if (found) return found.filePath;
    }
    return undefined;
  }

  async overview(): Promise<WebMemoryOverview> {
    const scan = await this.reader.scan();
    if (scan.missing) {
      return { you: {}, people: [], groups: [], topics: [], folders: [], journals: [], other: { files: 0, folders: [], archived: 0 }, truncated: scan.truncated, missing: scan.missing };
    }
    const budget = new ReadBudget(this.limits);
    // Marks only for files on disk now (a finding on a file since deleted or moved is not shown, or counted).
    const loopData = this.marks?.overview(onDiskOf(scan.files.map((f) => f.path), !scan.truncated && await this.ignoresCase()));
    const markOf = (path: string) => loopData?.paths.get(path);
    // The core first: it is the one card the page always leads with.
    const core = scan.files.find((f) => f.path === "MEMORY.md") ?? scan.files.find((f) => isCoreMemoryPath(f.path) && !f.path.includes("/"));
    const coreCard = core ? await this.coreCard(core.path, budget, markOf) : undefined;
    // People on a budget of their own, as /file reads them: both name the same owner.
    const people = await this.people(scan.files, new ReadBudget(this.limits), budget);
    const sections = new OverviewSections({ people, ownerPath: this.ownerPath(people), groupNames: this.context().groups(), markOf }, scan.dirs);
    for (const file of scan.files) if (file !== core) sections.add(file);
    const topics = await this.topicCards(sections.topics, budget, markOf);
    await this.describeFolders(sections.folders.values(), budget);
    const out: WebMemoryOverview = {
      you: { ...(coreCard ? { core: coreCard } : {}), ...(sections.person ? { person: sections.person } : {}) },
      ...overviewLists(sections, topics),
      truncated: scan.truncated || budget.exhausted || budget.missed,
      missing: scan.missing,
    };
    const loop = loopData?.loop;
    if (loop) out.loop = { ...loop, noDescription: out.topics.filter((t) => t.descriptionProblem).length };
    return out;
  }

  /** MEMORY.md's card: its size against the prompt's soft budget and its first lines; undefined when it cannot be read. */
  private async coreCard(path: string, budget: ReadBudget, markOf: MarkOf): Promise<CoreCard | undefined> {
    const read = await budget.file(this.reader, path);
    if (!read) return undefined;
    const size = coreSize(read.content);
    const card: CoreCard = {
      path, modifiedAt: read.modifiedAt, bytes: Buffer.byteLength(read.content),
      lines: size.lines + read.hiddenLines, softLines: MEMORY_SOFT_LINES, softBytes: MEMORY_SOFT_KB * 1024, hiddenLines: read.hiddenLines,
      preview: previewOf(read.content),
    };
    addMarks(card, markOf(path));
    return card;
  }

  /** A card for each topic, read within the budget. */
  private async topicCards(files: readonly ScannedFile[], budget: ReadBudget, markOf: MarkOf): Promise<WebMemoryFileCard[]> {
    const cards: WebMemoryFileCard[] = [];
    for (const file of files) {
      const read = await budget.head(this.reader, file.path);
      // Unreadable (a race with a link, a hard link made since the scan): not listed, and the answer is partial.
      if (!read) { if (budget.lastError !== "limit") continue; }
      const card = fileCard(file, read);
      addMarks(card, markOf(file.path));
      cards.push(card);
    }
    return cards;
  }

  /** Each folder's description from its README, within the budget, and whether its notes go by date. */
  private async describeFolders(folders: Iterable<OverviewFolder>, budget: ReadBudget): Promise<void> {
    for (const folder of folders) {
      if (folder.readme) {
        const read = await budget.head(this.reader, folder.readme.path);
        const description = read ? parseDescription(read.content) : undefined;
        if (description) folder.description = clip(description);
      }
      folder.dated = isDated(folder.names);
    }
  }

  /** One folder's own files, described, a page at a time, and its subfolders with their counts. */
  async folder(path: string, cursor: string | null): Promise<WebMemoryFolderPage> {
    const offset = cursor === null || cursor === "" ? 0 : /^\d{1,6}$/.test(cursor) ? Number(cursor) : NaN;
    if (!path || !Number.isFinite(offset)) throw new MemoryReadError("invalid_path");
    // Its own entries first, so a deep subfolder can never crowd them out.
    const scan = await this.reader.scan(path, { entries: 5000, ms: 500, depth: 0 });
    const own = [...scan.files];
    const dated = isDated(own.map((f) => basename(f.path)));
    // The README first (it says what the folder is), then newest first: by name when dated, else by time.
    own.sort((a, b) => Number(isReadme(b.path)) - Number(isReadme(a.path))
      || (dated ? basename(b.path).localeCompare(basename(a.path)) : b.modifiedAt - a.modifiedAt));
    const readme = own.find((f) => isReadme(f.path));
    let description: string | undefined;
    if (readme) description = parseDescription((await this.reader.head(readme.path).catch(() => undefined))?.content ?? "");
    const page = own.slice(offset, offset + FOLDER_PAGE);
    const marked = this.marks?.paths(onDiskOf(own.map((f) => f.path), !scan.truncated && await this.ignoresCase()));
    const listed = await this.pageCards(page, marked);
    const counted = await this.subfolderCounts(scan.dirs);
    return {
      path, ...(description ? { description: clip(description) } : {}), dated, total: own.length, files: listed.files, folders: counted.folders,
      ...(offset + FOLDER_PAGE < own.length ? { nextCursor: String(offset + FOLDER_PAGE) } : {}),
      truncated: scan.truncated || listed.truncated || counted.truncated,
    };
  }

  /** A card for each file of a folder's page, in order; `truncated` when one would not open as listed. */
  private async pageCards(page: readonly ScannedFile[], marked: Map<string, PublicPathMarks> | undefined): Promise<PageCards> {
    const files: WebMemoryFileCard[] = [];
    let truncated = false;
    for (const file of page) {
      let error: MemoryReadError | undefined;
      const read = await this.reader.head(file.path).catch((caught: unknown) => {
        if (caught instanceof MemoryReadError) { error = caught; return undefined; }
        throw caught;
      });
      // A file too large to describe is still listed; one that will not open as listed is not.
      if (!read && error?.code !== "limit") { truncated = true; continue; }
      const card = fileCard(file, read);
      addMarks(card, marked?.get(file.path));
      files.push(card);
    }
    return { files, truncated };
  }

  /** Each subfolder counted on its own, within what is left of one budget; `truncated` when one was not counted whole. */
  private async subfolderCounts(dirs: readonly string[]): Promise<SubfolderCounts> {
    const deadline = Date.now() + 500;
    const folders: WebMemoryFolderPage["folders"] = [];
    let truncated = false;
    for (const dir of dirs) {
      const left = deadline - Date.now();
      const inside = left > 0 ? await this.reader.scan(dir, { entries: 2000, ms: left }).catch(() => undefined) : undefined;
      if (!inside || inside.truncated) truncated = true;
      folders.push({ path: dir, files: inside?.files.length ?? 0, modifiedAt: Math.max(0, ...(inside?.files ?? []).map((f) => f.modifiedAt)) });
    }
    return { folders, truncated };
  }

  /** `/memory/file` with where the page files it, its description and, for a people record, the parsed card. */
  async file(path: string): Promise<WebMemoryFile> {
    const file = await this.reader.file(path);
    const description = parseDescription(file.content);
    let category: WebMemoryCategory;
    let person: WebMemoryPerson | undefined;
    const parts = path.split("/");
    if (parts.length === 2 && isPeopleMemoryPath(path)) {
      const record = parsePersonFile(file.content, path, false);
      let ownerPath: string | undefined;
      if (record) {
        // The same people the overview reads (its own folder, as wide a scan), so both name the same owner.
        const scan = await this.reader.scan(parts[0], { entries: 5000, ms: 800, depth: 0 }).catch(() => undefined);
        const people = scan ? await this.people(scan.files, new ReadBudget(this.limits), undefined) : new Map<string, { record: PersonRecord; modifiedAt: number }>();
        ownerPath = this.ownerPath(people);
        // Asked for in another case than the listing spells it: the same record on a
        // case-insensitive disk, unless the listing has this spelling too (then it is another file).
        if (ownerPath && ownerPath !== path && lower(ownerPath) === lower(path) && !scan?.files.some((f) => f.path === path)) ownerPath = path;
        person = personCard(record, path, file.modifiedAt);
      }
      category = categoryOf(path, { person: !!record, ownerPath });
    } else category = categoryOf(path);
    // Line numbers are found in the content returned here (withheld lines already left out).
    // Ledger paths name this file when they are its spelling, or (a disk that ignores case) the only one its folder has.
    let marks: WebMemoryFile["marks"];
    if (this.marks) {
      const dir = path.split("/").slice(0, -1).join("/");
      const siblings = await this.reader.scan(dir, { entries: 5000, ms: 300, depth: 0 }).catch(() => undefined);
      const complete = !!siblings && !siblings.truncated;
      marks = this.marks.file(path, file.content, onDiskOf([...(siblings?.files.map((f) => f.path) ?? []).filter((p) => p !== path), path], complete && await this.ignoresCase()));
    }
    return { ...file, ...(description ? { description } : {}), category, ...(person ? { person } : {}), ...(marks ? { marks } : {}) };
  }

  /** Only then may a ledger path name a listed file in another case. Unknown counts as no. */
  private async ignoresCase(): Promise<boolean> {
    this.caseless ??= (async () => {
      try {
        const root = this.reader.root;
        const swapped = root.replace(/[^/]+$/, (name) => name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase());
        if (swapped === root) return false;
        const [a, b] = await Promise.all([stat(root), stat(swapped)]);
        return a.dev === b.dev && a.ino === b.ino;
      } catch { return false; }
    })();
    return this.caseless;
  }
  private caseless?: Promise<boolean>;

  /** `/memory/checks`: the findings still to be handled on public files; none when there is no loop data. */
  async checks(): Promise<WebMemoryChecks> {
    if (!this.marks) return { checks: [], truncated: false };
    // Only files on disk now: a finding on one since deleted or moved away is not listed.
    const scan = await this.reader.scan();
    const list = this.marks.checks(onDiskOf(scan.files.map((f) => f.path), !scan.truncated && await this.ignoresCase())) ?? { checks: [], truncated: false };
    // A partial scan may have missed the file a finding is on: the list says it may be incomplete.
    return scan.truncated ? { ...list, truncated: true } : list;
  }
}

function conversationOf(groups: ReturnType<MemoryViewContext["groups"]>, dir: string): Partial<WebMemoryGroup> {
  // The folder is the key's file stem, injective up to case: on a
  // case-insensitive disk the folder may differ from the stem in case only.
  const found = groups.get(dir) ?? [...groups.entries()].find(([name]) => lower(name) === lower(dir))?.[1];
  return found ? { ...(found.title ? { title: found.title } : {}), channel: found.channel, sessionId: found.sessionId } : {};
}

/** What one overview may still read; a file it cannot read is skipped, not fatal. */
class ReadBudget {
  private files = 0; private bytes = 0; private readonly deadline: number;
  exhausted = false;
  /** A file it was meant to read could not be: the answer is partial. */
  missed = false;
  /** Why the last read that failed did. */
  lastError?: MemoryReadError["code"];
  constructor(private readonly limits: MemoryViewLimits) { this.deadline = Date.now() + limits.ms; }
  private allow(): boolean {
    if (this.files >= this.limits.files || this.bytes >= this.limits.bytes || Date.now() > this.deadline) this.exhausted = true;
    return !this.exhausted;
  }
  async file(reader: MemoryReader, path: string) { return this.take(() => reader.file(path)); }
  async head(reader: MemoryReader, path: string, bytes?: number) { return this.take(() => reader.head(path, bytes)); }
  private async take<T extends { content: string }>(read: () => Promise<T>): Promise<(T & { cut: boolean }) | undefined> {
    this.lastError = undefined;
    if (!this.allow()) { this.lastError = "limit"; return undefined; }
    this.files++;
    try {
      const value = await read();
      // What was read, withheld lines included: not only what is shown.
      this.bytes += "read" in value && typeof value.read === "number" ? value.read : Buffer.byteLength(value.content);
      return { cut: false, ...value };
    } catch (error) {
      if (error instanceof MemoryReadError) { this.missed = true; this.lastError = error.code; return undefined; }
      throw error;
    }
  }
}
