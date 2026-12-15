import { MemoryReadError, type MemoryReader, type MemoryScan } from "../workspace/memory-reader.js";
import {
  coreSize, descriptionProblem, isArchiveMemoryPath, isCoreMemoryPath, isIncomingMemoryPath, isJournalMemoryPath, isPeopleMemoryPath,
  MEMORY_SOFT_KB, MEMORY_SOFT_LINES, parseDescription,
} from "../workspace/memory-index.js";
import { findPersonByName, parsePersonFile, type PersonRecord } from "../people.js";
import { isValidTimeZone } from "../timezone.js";
import type {
  WebMemoryCategory, WebMemoryFile, WebMemoryFileCard, WebMemoryFolder, WebMemoryFolderPage, WebMemoryGroup, WebMemoryOverview, WebMemoryPerson,
} from "./protocol.js";

/**
 * The Study's Memory page, sorted into sections (`docs/web-ui.md`, Memory):
 * the owner (`MEMORY.md` and the owner's own people record), people, groups,
 * topics, folders, journals, and the rest. Everything goes through
 * {@link MemoryReader}, so `memory/private/` is never listed, read or counted
 * here either, and a private path reads as not found.
 *
 * The rules, first match wins (`categoryOf`): MEMORY.md and the owner's
 * record are "you"; `groups/<dir>/…` a group; `people/<file>.md` with a name a
 * person; under any `journal/` a journal, any `archive/` the archive; a
 * top-level file a topic; a file in any other top-level folder that folder's
 * (one with no README description is still a folder, flagged); the rest
 * "other". A rule that cannot decide (a people file with no name) lets the
 * file fall through, never fails the page.
 */

/** Who the owner is, and which conversation saves into which group folder. */
export interface MemoryViewContext {
  /** `owner.name` and `owner.displayName`: the people record either names is the owner's. */
  ownerNames: string[];
  /** Group folder name (under groups/) → its conversation. */
  groups: Map<string, { title?: string; channel: string; sessionId: string }>;
}

/** Bounds on what one overview reads beyond the scan: files, bytes, time. */
const OVERVIEW_READ_FILES = 800;
const OVERVIEW_READ_BYTES = 8 * 1024 * 1024;
const OVERVIEW_READ_MS = 1500;
const FOLDER_PAGE = 100;
const JOURNAL_RECENT = 8;
const PREVIEW_LINES = 3;
const CLIP = 200;
const DATED = /^\d{4}-\d{2}-\d{2}/;

const lower = (part: string) => part.toLowerCase();
const basename = (path: string) => path.split("/").at(-1)!;
const clip = (text: string) => Array.from(text).length > CLIP ? Array.from(text).slice(0, CLIP - 1).join("") + "…" : text;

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
  if (parts.length >= 3 && lower(parts[0]) === "groups") return "group";
  if (parts.length === 2 && isPeopleMemoryPath(path) && opts.person) return "person";
  if (isJournalMemoryPath(path)) return "journal";
  if (isArchiveMemoryPath(path)) return "archive";
  if (parts.length === 1) return "topic";
  if (!isReservedTop(parts[0])) return "folder";
  return "other";
}

/** A people record as the page shows it: which channels it is bound on, never the handles. */
function personCard(record: PersonRecord, path: string, modifiedAt: number): WebMemoryPerson {
  // The first line of prose: headings skipped, a list marker dropped.
  const excerpt = record.notes.split("\n").filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim()).find(Boolean);
  return {
    path, name: record.name, aliases: record.aliases,
    ...(record.timezone ? { timezone: record.timezone } : {}),
    ...(record.timezone && !isValidTimeZone(record.timezone) ? { timezoneInvalid: true as const } : {}),
    channels: Object.keys(record.handles).sort(),
    ...(excerpt ? { excerpt: clip(excerpt) } : {}),
    modifiedAt,
  };
}

function fileCard(path: string, content: string | undefined, modifiedAt: number, bytes: number): WebMemoryFileCard {
  if (content === undefined) return { path, modifiedAt, bytes };
  const description = parseDescription(content);
  const problem = descriptionProblem(content);
  return { path, ...(description ? { description: clip(description) } : {}), ...(problem ? { descriptionProblem: problem } : {}), modifiedAt, bytes };
}

/** Its first lines worth showing: past the frontmatter, not headings, not blank. */
function previewOf(content: string): string[] {
  let lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() === "---") {
    const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
    if (close > 0) lines = lines.slice(close + 1);
  }
  return lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#") && !/^[-*_]{3,}$/.test(line))
    .slice(0, PREVIEW_LINES).map(clip);
}

function isDated(names: string[]): boolean {
  const notes = names.filter((name) => lower(name) !== "readme.md");
  return notes.length > 0 && notes.filter((name) => DATED.test(name)).length * 2 >= notes.length;
}

/** The README of a folder, among scanned files: `README.md` in any case. */
function readmeOf(files: MemoryScan["files"], dir: string) {
  return files.find((file) => file.path.startsWith(`${dir}/`) && file.path.split("/").length === dir.split("/").length + 1 && lower(basename(file.path)) === "readme.md");
}

export class MemoryView {
  constructor(private readonly reader: MemoryReader, private readonly context: () => MemoryViewContext) {}

  /** The public people records (`people/*.md` with a name), each by its path. */
  private async people(files: MemoryScan["files"], budget: ReadBudget): Promise<Map<string, { record: PersonRecord; modifiedAt: number }>> {
    const people = new Map<string, { record: PersonRecord; modifiedAt: number }>();
    for (const file of files) {
      if (file.path.split("/").length !== 2 || !isPeopleMemoryPath(file.path)) continue;
      const read = await budget.file(this.reader, file.path);
      if (!read) continue;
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
    const empty: WebMemoryOverview = { you: {}, people: [], groups: [], topics: [], folders: [], journals: [], other: { files: 0, folders: [], archived: 0 }, truncated: scan.truncated, missing: scan.missing };
    if (scan.missing) return empty;
    const budget = new ReadBudget();
    const people = await this.people(scan.files, budget);
    const ownerPath = this.ownerPath(people);
    const out = empty;
    const groups = new Map<string, WebMemoryGroup>();
    const folders = new Map<string, WebMemoryFolder>();
    const journals = new Map<string, string[]>();
    const otherFolders = new Set<string>();
    const context = this.context();
    for (const dir of scan.dirs) {
      const parts = dir.split("/");
      if (parts.length === 1 && !isReservedTop(dir)) folders.set(dir, { path: dir, files: 0, modifiedAt: 0, dated: false });
    }
    for (const file of scan.files) {
      const category = categoryOf(file.path, { person: people.has(file.path), ownerPath });
      const parts = file.path.split("/");
      switch (category) {
        case "you":
          if (file.path === ownerPath) { const p = people.get(file.path)!; out.you.person = personCard(p.record, file.path, p.modifiedAt); break; }
          {
            const read = await budget.file(this.reader, file.path);
            if (!read) { out.truncated = true; break; }
            const size = coreSize(read.content);
            out.you.core = {
              ...fileCard(file.path, read.content, read.modifiedAt, file.bytes),
              lines: size.lines + read.hiddenLines, softLines: MEMORY_SOFT_LINES, softBytes: MEMORY_SOFT_KB * 1024, hiddenLines: read.hiddenLines,
              preview: previewOf(read.content),
            };
          }
          break;
        case "person": { const p = people.get(file.path)!; out.people.push(personCard(p.record, file.path, p.modifiedAt)); break; }
        case "group": {
          const dir = parts[1];
          const group = groups.get(dir) ?? { dir, ...conversationOf(context, dir), files: 0, modifiedAt: 0 };
          group.files++; group.modifiedAt = Math.max(group.modifiedAt, file.modifiedAt);
          groups.set(dir, group);
          break;
        }
        case "topic": {
          const read = await budget.head(this.reader, file.path);
          if (!read) out.truncated = true;
          out.topics.push(fileCard(file.path, read?.content, file.modifiedAt, file.bytes));
          break;
        }
        case "folder": {
          const folder = folders.get(parts[0]) ?? { path: parts[0], files: 0, modifiedAt: 0, dated: false };
          if (!(parts.length === 2 && lower(parts[1]) === "readme.md")) folder.files++;
          folder.modifiedAt = Math.max(folder.modifiedAt, file.modifiedAt);
          folders.set(parts[0], folder);
          break;
        }
        case "journal": {
          const at = parts.findIndex((part, i) => i < parts.length - 1 && lower(part) === "journal");
          const dir = parts.slice(0, at + 1).join("/");
          journals.set(dir, [...(journals.get(dir) ?? []), file.path]);
          break;
        }
        case "archive": out.other.archived++; break;
        default: out.other.files++; if (parts.length > 1) otherFolders.add(parts[0]); break;
      }
    }
    for (const folder of folders.values()) {
      const readme = readmeOf(scan.files, folder.path);
      if (readme) {
        const read = await budget.head(this.reader, readme.path);
        const description = read ? parseDescription(read.content) : undefined;
        if (description) folder.description = clip(description);
        else if (!read) out.truncated = true;
      }
      folder.dated = isDated(scan.files.filter((f) => f.path.split("/").length === 2 && f.path.startsWith(`${folder.path}/`)).map((f) => basename(f.path)));
    }
    out.people.sort((a, b) => a.name.localeCompare(b.name));
    out.groups = [...groups.values()].sort((a, b) => b.modifiedAt - a.modifiedAt);
    out.topics.sort((a, b) => b.modifiedAt - a.modifiedAt);
    // A folder with no notes at all (pictures only) is not one the page lists.
    out.folders = [...folders.values()].filter((f) => f.files > 0 || f.description).sort((a, b) => b.modifiedAt - a.modifiedAt);
    out.journals = [...journals.entries()].map(([path, files]) => {
      const sorted = files.sort((a, b) => basename(b).localeCompare(basename(a)));
      return { path, files: files.length, ...(sorted[0] ? { latest: sorted[0] } : {}), recent: sorted.slice(0, JOURNAL_RECENT) };
    }).sort((a, b) => a.path.localeCompare(b.path));
    out.other.folders = [...otherFolders].sort();
    out.truncated ||= budget.exhausted;
    return out;
  }

  /** One folder's own files, described, a page at a time, and its subfolders with their counts. */
  async folder(path: string, cursor: string | null): Promise<WebMemoryFolderPage> {
    const offset = cursor === null || cursor === "" ? 0 : /^\d{1,6}$/.test(cursor) ? Number(cursor) : NaN;
    if (!path || !Number.isFinite(offset)) throw new MemoryReadError("invalid_path");
    const scan = await this.reader.scan(path, { entries: 5000, ms: 500 });
    const depth = path.split("/").length + 1;
    const own = scan.files.filter((f) => f.path.split("/").length === depth);
    const names = own.map((f) => basename(f.path));
    const dated = isDated(names);
    const isReadme = (f: { path: string }) => lower(basename(f.path)) === "readme.md";
    // The README first (it says what the folder is), then newest first: by name when dated, else by time.
    own.sort((a, b) => Number(isReadme(b)) - Number(isReadme(a))
      || (dated ? basename(b.path).localeCompare(basename(a.path)) : b.modifiedAt - a.modifiedAt));
    const readme = readmeOf(scan.files, path);
    let description: string | undefined;
    if (readme) description = parseDescription((await this.reader.head(readme.path).catch(() => undefined))?.content ?? "");
    const page = own.slice(offset, offset + FOLDER_PAGE);
    const files: WebMemoryFileCard[] = [];
    for (const file of page) {
      const read = await this.reader.head(file.path).catch((error: unknown) => {
        if (error instanceof MemoryReadError) return undefined;
        throw error;
      });
      files.push(fileCard(file.path, read?.content, file.modifiedAt, file.bytes));
    }
    const folders = scan.dirs.filter((dir) => dir.split("/").length === depth).map((dir) => {
      const inside = scan.files.filter((f) => f.path.startsWith(`${dir}/`));
      return { path: dir, files: inside.length, modifiedAt: Math.max(0, ...inside.map((f) => f.modifiedAt)) };
    });
    return {
      path, ...(description ? { description: clip(description) } : {}), dated, files, folders,
      ...(offset + FOLDER_PAGE < own.length ? { nextCursor: String(offset + FOLDER_PAGE) } : {}),
      truncated: scan.truncated,
    };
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
        const scan = await this.reader.scan(parts[0], { entries: 600, ms: 300 }).catch(() => undefined);
        const people = scan ? await this.people(scan.files, new ReadBudget()) : new Map();
        ownerPath = this.ownerPath(people);
        person = personCard(record, path, file.modifiedAt);
      }
      category = categoryOf(path, { person: !!record, ownerPath });
    } else category = categoryOf(path);
    return { ...file, ...(description ? { description } : {}), category, ...(person ? { person } : {}) };
  }
}

function conversationOf(context: MemoryViewContext, dir: string): Partial<WebMemoryGroup> {
  // The folder is the key's file stem, injective up to case: on a
  // case-insensitive disk the folder may differ from the stem in case only.
  const found = context.groups.get(dir) ?? [...context.groups.entries()].find(([name]) => lower(name) === lower(dir))?.[1];
  return found ? { ...(found.title ? { title: found.title } : {}), channel: found.channel, sessionId: found.sessionId } : {};
}

/** What one overview may still read; a file it cannot read is skipped, not fatal. */
class ReadBudget {
  private files = 0; private bytes = 0; private readonly deadline = Date.now() + OVERVIEW_READ_MS;
  exhausted = false;
  private allow(): boolean {
    if (this.files >= OVERVIEW_READ_FILES || this.bytes >= OVERVIEW_READ_BYTES || Date.now() > this.deadline) this.exhausted = true;
    return !this.exhausted;
  }
  async file(reader: MemoryReader, path: string) { return this.take(() => reader.file(path)); }
  async head(reader: MemoryReader, path: string) { return this.take(() => reader.head(path)); }
  private async take<T extends { content: string }>(read: () => Promise<T>): Promise<T | undefined> {
    if (!this.allow()) return undefined;
    this.files++;
    try {
      const value = await read();
      this.bytes += Buffer.byteLength(value.content);
      return value;
    } catch (error) {
      if (error instanceof MemoryReadError) return undefined;
      throw error;
    }
  }
}
