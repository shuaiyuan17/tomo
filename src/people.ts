import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { isEnoent, writeFileAtomicSync } from "./fs-utils.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { log } from "./logger.js";
import { canonicalTimeZone, validTimeZone } from "./timezone.js";
import { normalizeImessageHandle } from "./sessions/keys.js";
import { formatGroupSender } from "./agent/inbound-markers.js";

/**
 * People registry: one markdown file per person, with `key: value`
 * frontmatter and freeform notes below. The harness resolves group-chat
 * senders against these records deterministically (stable channel ids first,
 * then names/aliases), so recognition does not depend on the model consulting
 * memory.
 *
 * Layout:
 * - `<workspace>/memory/people/`: normal records, visible everywhere.
 * - `<workspace>/memory/private/people/`: DM-only records. They live under the
 *   private memory subtree, so the group-session guard hook blocks file reads,
 *   and they are kept out of group prompts here.
 */

export interface PersonRecord {
  name: string;
  /** Alternate names / nicknames, any language. */
  aliases: string[];
  /** channel name → stable sender id (telegram user id, imessage address). */
  handles: Record<string, string>;
  /**
   * IANA identifier for where this person keeps their clock (`Asia/Tokyo`),
   * kept as the file spells it. Validated at the point of use
   * (`personTimeZone`), so one unusable value cannot cost the rest of the
   * record.
   */
  timezone?: string;
  /** Unrecognized frontmatter keys, preserved verbatim on rewrite. */
  extra: Record<string, string>;
  /** Freeform notes below the frontmatter. Never injected into group prompts. */
  notes: string;
  filePath: string;
  /** True when the record lives under memory/private/people/. */
  isPrivate: boolean;
}

export interface PeopleDirs {
  publicDir: string;
  privateDir: string;
}

/** Channels whose frontmatter key is treated as a handle binding. */
const HANDLE_CHANNELS = ["telegram", "imessage"] as const;

const RESERVED_KEYS = new Set(["name", "aliases", "timezone", ...HANDLE_CHANNELS]);
/** Skip pathological files rather than pulling megabytes into every prompt build. */
const MAX_PERSON_FILE_BYTES = 64 * 1024;
const MAX_PEOPLE_FILES = 500;

export function defaultPeopleDirs(): PeopleDirs {
  const memoryDir = join(defaultRuntimePaths.workspaceDir, "memory");
  return {
    publicDir: join(memoryDir, "people"),
    privateDir: join(memoryDir, "private", "people"),
  };
}

/**
 * Normalize a handle the same way the channel normalizes sender ids, so a
 * hand-written `imessage: +1 (415) 555-1234` still matches the wire form.
 * iMessage goes through `normalizeImessageHandle` (src/sessions/keys.ts), the
 * one normal form config, the owner match and the imsg channel already use;
 * other channels' ids are compared trimmed.
 */
export function normalizeHandle(channel: string, value: string): string {
  return channel === "imessage" ? normalizeImessageHandle(value) : value.trim();
}

/**
 * The E.164 number a stored iMessage handle means when read the legacy way
 * (every digit and `+` of the value kept), for records written that way.
 * Consulted only for stored values the shared normalizer leaves alone (a
 * `tel:` prefix, a note after the number), and only when that yields an
 * unambiguous `+<8-15 digits>`: never bare digits, which would fold
 * `urn:biz:1234-abc` into `1234`.
 */
function legacyStoredImessageNumber(stored: string): string | undefined {
  if (stored.includes("@")) return undefined;
  const legacy = stored.trim().replace(/[^\d+]/g, "");
  return /^\+\d{8,15}$/.test(legacy) ? legacy : undefined;
}

function storedHandleMatches(channel: string, stored: string, target: string): boolean {
  if (normalizeHandle(channel, stored) === target) return true;
  return channel === "imessage" && legacyStoredImessageNumber(stored) === target;
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function stripQuotes(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1).trim();
  }
  return v;
}

function parseAliases(raw: string): string[] {
  let v = stripQuotes(raw);
  // Tolerate the YAML inline-array form the memory instructions use elsewhere.
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1);
  return v
    .split(/[,、，]/)
    .map((a) => stripQuotes(a))
    .filter(Boolean);
}

/** Undefined when the file has no usable frontmatter `name:`: malformed files
 *  are skipped, not fatal. */
export function parsePersonFile(content: string, filePath: string, isPrivate: boolean): PersonRecord | undefined {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return undefined;

  const record: PersonRecord = {
    name: "",
    aliases: [],
    handles: {},
    extra: {},
    notes: lines.slice(end + 1).join("\n").trim(),
    filePath,
    isPrivate,
  };

  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2];
    if (key === "name") record.name = stripQuotes(value);
    else if (key === "aliases") record.aliases = parseAliases(value);
    else if (key === "timezone") {
      // Stored verbatim; see PersonRecord.timezone.
      const v = stripQuotes(value);
      if (v) record.timezone = v;
    } else if ((HANDLE_CHANNELS as readonly string[]).includes(key)) {
      const v = stripQuotes(value);
      if (v) record.handles[key] = v;
    } else if (value.trim()) record.extra[key] = value.trim();
  }

  return record.name ? record : undefined;
}

export function serializePersonRecord(record: PersonRecord): string {
  const front = [`name: ${record.name}`];
  if (record.aliases.length > 0) front.push(`aliases: ${record.aliases.join(", ")}`);
  for (const channel of HANDLE_CHANNELS) {
    const v = record.handles[channel];
    if (v) front.push(`${channel}: ${v}`);
  }
  if (record.timezone) front.push(`timezone: ${record.timezone}`);
  for (const [key, value] of Object.entries(record.extra)) {
    if (!RESERVED_KEYS.has(key)) front.push(`${key}: ${value}`);
  }
  return `---\n${front.join("\n")}\n---\n${record.notes ? `\n${record.notes}\n` : ""}`;
}

/**
 * The reason each path was last warned about, so a broken person file costs
 * one log line rather than one per message: `loadPeople` runs on the inbound
 * message path, and a malformed file would otherwise drown the log.
 *
 * Keyed by reason and cleared on a good load: a file that goes from oversized
 * to unparseable is said once too, and a record repaired and then broken
 * again is reported again.
 */
const warnedPeoplePaths = new Map<string, string>();

/** See {@link warnedPeoplePaths}. */
function warnOncePerPath(path: string, reason: string, emit: () => void): void {
  if (warnedPeoplePaths.get(path) === reason) return;
  // Past a generous multiple of the working set (`MAX_PEOPLE_FILES` plus
  // directories), paths are churning; starting over costs one repeated
  // warning rather than unbounded memory.
  if (warnedPeoplePaths.size > MAX_PEOPLE_FILES * 4) warnedPeoplePaths.clear();
  warnedPeoplePaths.set(path, reason);
  emit();
}

function loadDir(dir: string, isPrivate: boolean, budget: { remaining: number }, strict: boolean): PersonRecord[] {
  // Strict: only ENOENT means "no directory" (below). existsSync is false for
  // an inaccessible path too (EACCES), which would read as nobody there.
  if (!strict && !existsSync(dir)) return [];
  const records: PersonRecord[] = [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch (err) {
    if (strict && isEnoent(err)) return [];
    warnOncePerPath(dir, "unreadable-dir", () => log.warn({ err, dir }, "Failed to read people directory"));
    if (strict) throw err;
    return [];
  }
  warnedPeoplePaths.delete(dir);
  for (const file of files) {
    if (budget.remaining <= 0) break;
    const filePath = join(dir, file);
    try {
      if (statSync(filePath).size > MAX_PERSON_FILE_BYTES) {
        warnOncePerPath(filePath, "oversized", () => log.warn({ filePath }, "Skipping oversized person file"));
        continue;
      }
      const parsed = parsePersonFile(readFileSync(filePath, "utf-8"), filePath, isPrivate);
      if (parsed) {
        records.push(parsed);
        budget.remaining--;
        warnedPeoplePaths.delete(filePath);
      } else {
        // Hand-written wrong or torn by a half-finished write: the person
        // stops being recognised, so name the file to repair (once; see
        // warnedPeoplePaths).
        warnOncePerPath(filePath, "no-frontmatter", () =>
          log.warn({ filePath }, "Person file has no usable frontmatter; skipping"));
      }
    } catch (err) {
      warnOncePerPath(filePath, "unreadable", () => log.warn({ err, filePath }, "Failed to read person file"));
      if (strict) throw err;
    }
  }
  return records;
}

/** Group-session callers must pass `includePrivate: false` so private people
 *  never leak into group flows. `strict`: throw when a directory or record
 *  cannot be read (an I/O error) instead of leaving it out, for callers to
 *  whom a partial roster would mean "these people are gone". Oversized or
 *  malformed records are skipped either way. */
export function loadPeople(opts: { includePrivate: boolean; dirs?: PeopleDirs; strict?: boolean }): PersonRecord[] {
  const dirs = opts.dirs ?? defaultPeopleDirs();
  const budget = { remaining: MAX_PEOPLE_FILES };
  const strict = !!opts.strict;
  const records = loadDir(dirs.publicDir, false, budget, strict);
  if (opts.includePrivate) records.push(...loadDir(dirs.privateDir, true, budget, strict));
  return records;
}

/**
 * One registry read, shared by every consumer on one inbound message or batch
 * (the transcript line, the prompt line, the sender's time zone), instead of a
 * synchronous `readdir` plus `stat` and `readFile` per record for each.
 *
 * Request-scoped, not a cache: created at the top of an ingress path and gone
 * with it, so it cannot serve a stale record to a later turn.
 *
 * The read is lazy and takes the widest scope once, deriving the narrower one
 * by filter: the same records `loadPeople({ includePrivate: false })` returns,
 * since public records are read first and the file budget applies in that
 * order. Callers still say which scope they are entitled to.
 */
export interface PeopleSnapshot {
  scoped(includePrivate: boolean): PersonRecord[];
}

export function createPeopleSnapshot(dirs?: PeopleDirs): PeopleSnapshot {
  let all: PersonRecord[] | undefined;
  let publicOnly: PersonRecord[] | undefined;
  return {
    scoped(includePrivate: boolean): PersonRecord[] {
      all ??= loadPeople({ includePrivate: true, dirs });
      if (includePrivate) return all;
      return (publicOnly ??= all.filter((p) => !p.isPrivate));
    },
  };
}

export function findPersonByHandle(people: PersonRecord[], channel: string, senderId: string): PersonRecord | undefined {
  const target = normalizeHandle(channel, senderId);
  return people.find((p) => {
    const h = p.handles[channel];
    return h !== undefined && target !== "" && storedHandleMatches(channel, h, target);
  });
}

/** All records whose canonical name or an alias matches (case/space-insensitive). */
function findPeopleByName(people: PersonRecord[], name: string): PersonRecord[] {
  const target = normalizeName(name);
  if (!target) return [];
  return people.filter(
    (p) => normalizeName(p.name) === target || p.aliases.some((a) => normalizeName(a) === target),
  );
}

/** Single unambiguous name match — undefined when zero or multiple records match. */
export function findPersonByName(people: PersonRecord[], name: string): PersonRecord | undefined {
  const matches = findPeopleByName(people, name);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Collapse a display name to its letters/numbers (any script) so decorated
 *  profile names ("ja 🚀", "阿丽✨") can match a plain alias. */
function strippedName(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/** No fuzzy match on a single character: "K." matching alias "k" is more
 *  likely a different person than a decoration. */
const MIN_STRIPPED_MATCH_CHARS = 2;

/**
 * Display-name resolution for wire names: exact name/alias match first; when
 * nothing matches exactly, compare with decorations (emoji, symbols,
 * punctuation) stripped from both sides. Each stage requires a unique match;
 * an exact-stage ambiguity does not fall through. Not used by upsertPerson,
 * whose `match` stays exact so the tool never fuzzy-edits the wrong record.
 */
export function findPersonByDisplayName(people: PersonRecord[], name: string): PersonRecord | undefined {
  const exact = findPeopleByName(people, name);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;

  const target = strippedName(name);
  if (target.length < MIN_STRIPPED_MATCH_CHARS) return undefined;
  const stripped = people.filter(
    (p) => strippedName(p.name) === target || p.aliases.some((a) => strippedName(a) === target),
  );
  return stripped.length === 1 ? stripped[0] : undefined;
}

/** Resolve a sender to a person: stable handle first, then unambiguous name/alias. */
function resolveSender(
  people: PersonRecord[],
  channel: string,
  senderName: string,
  senderId?: string,
): PersonRecord | undefined {
  if (senderId) {
    const byHandle = findPersonByHandle(people, channel, senderId);
    if (byHandle) return byHandle;
  }
  return findPersonByDisplayName(people, senderName);
}

/**
 * The time zone a record renders with, or undefined: the one gate every
 * surface goes through. An unusable identifier is dropped here (logged once,
 * see src/timezone.ts).
 */
export function personTimeZone(person: PersonRecord | undefined): string | undefined {
  if (!person?.timezone) return undefined;
  return validTimeZone(person.timezone, { person: person.name, file: person.filePath });
}

/**
 * The sender's own time zone for this message, or undefined when they do not
 * resolve to a record, the record has none, or its value is unusable.
 *
 * `people` decides the visibility scope: a group caller passes a public-only
 * list, so a private record never contributes a time zone to a group's
 * message envelope.
 */
export function resolveSenderTimeZone(
  people: PersonRecord[],
  channel: string,
  senderName: string,
  senderId?: string,
): string | undefined {
  return personTimeZone(resolveSender(people, channel, senderName, senderId));
}

/**
 * Sender prefix for group transcript lines: the wire display name, annotated
 * with the canonical name when they differ: `ja 🚀 (John Appleseed)`. The name the
 * group sees comes first; that is who Tomo should address. A display name
 * that could pass for a harness marker is quoted (formatGroupSender).
 */
export function annotateSenderName(
  people: PersonRecord[],
  channel: string,
  senderName: string,
  senderId?: string,
): string {
  const person = resolveSender(people, channel, senderName, senderId);
  const label = formatGroupSender(senderName);
  if (!person || normalizeName(person.name) === normalizeName(senderName)) return label;
  return `${label} (${person.name})`;
}

function slugForName(name: string): string {
  const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  return slug || "person";
}

/**
 * Write a person record atomically.
 *
 * This runs on the message path (`upsert_person`, and auto-binding a group
 * sender), racing every reader of the file. A plain `writeFileSync` truncates
 * first, so a reader in that window would see no frontmatter and the person
 * would stop being recognised; a crash in the window would make that
 * permanent.
 */
export function savePersonRecord(record: PersonRecord): void {
  mkdirSync(dirname(record.filePath), { recursive: true });
  writeFileAtomicSync(record.filePath, serializePersonRecord(record), { fsync: true });
}

export interface UpsertPersonInput {
  /** Canonical name to set (and to match on when `match` is omitted). */
  name: string;
  /** Existing name/alias to locate the record; pass when renaming. */
  match?: string;
  aliases?: string[];
  /** Replace the alias list instead of merging into it. */
  replaceAliases?: boolean;
  telegram?: string;
  imessage?: string;
  /** IANA identifier; the empty string clears it, like the handles above. */
  timezone?: string;
  /** Replaces the freeform notes body when provided. */
  notes?: string;
  /** Create the record under the private (DM-only) subtree. */
  isPrivate?: boolean;
}

export interface UpsertPersonResult {
  record: PersonRecord;
  created: boolean;
}

/**
 * Create or update a person record. Matching is by `match` (or `name`) against
 * canonical names and aliases of the loaded scope. Throws on ambiguity so a
 * caller never silently edits the wrong friend.
 */
export function upsertPerson(
  input: UpsertPersonInput,
  opts: { includePrivate: boolean; dirs?: PeopleDirs },
): UpsertPersonResult {
  const dirs = opts.dirs ?? defaultPeopleDirs();
  // Strict: a record that cannot be read would not be matched, and this would
  // create a second record for the same person.
  const people = loadPeople({ includePrivate: opts.includePrivate, dirs, strict: true });
  // Checked before anything on disk changes. Rejected rather than
  // stored-and-ignored: the model can correct a tool call at once, while a
  // typo that silently never renders goes unnoticed. Stored canonicalized.
  const rawZone = input.timezone?.trim();
  const timezone = rawZone ? canonicalTimeZone(rawZone) : undefined;
  if (rawZone && !timezone) {
    throw new Error(`"${rawZone}" is not a valid IANA time zone identifier (e.g. "Asia/Tokyo", "America/New_York").`);
  }
  const matchKey = input.match ?? input.name;
  const matches = findPeopleByName(people, matchKey);
  if (matches.length > 1) {
    throw new Error(
      `"${matchKey}" matches ${matches.length} people (${matches.map((p) => p.name).join(", ")}) — use a more specific \`match\`.`,
    );
  }

  let record = matches[0];
  let created = false;
  let movedFrom: string | undefined;
  if (!record) {
    const dir = input.isPrivate ? dirs.privateDir : dirs.publicDir;
    mkdirSync(dir, { recursive: true });
    let file = `${slugForName(input.name)}.md`;
    for (let i = 2; existsSync(join(dir, file)); i++) file = `${slugForName(input.name)}-${i}.md`;
    record = {
      name: input.name,
      aliases: [],
      handles: {},
      extra: {},
      notes: "",
      filePath: join(dir, file),
      isPrivate: !!input.isPrivate,
    };
    created = true;
  } else if (input.isPrivate !== undefined && input.isPrivate !== record.isPrivate) {
    // Move between public/private subtrees, keeping the filename.
    const dir = input.isPrivate ? dirs.privateDir : dirs.publicDir;
    mkdirSync(dir, { recursive: true });
    let file = basename(record.filePath);
    for (let i = 2; existsSync(join(dir, file)); i++) {
      file = `${basename(record.filePath, ".md")}-${i}.md`;
    }
    movedFrom = record.filePath;
    record.filePath = join(dir, file);
    record.isPrivate = input.isPrivate;
  }

  const previousName = record.name;
  record.name = input.name;
  const merged = input.aliases
    ? (input.replaceAliases ? [...input.aliases] : [...record.aliases, ...input.aliases])
    : [...record.aliases];
  // On a rename, keep the old canonical name reachable as an alias.
  if (!created && normalizeName(previousName) !== normalizeName(input.name)) {
    merged.push(previousName);
  }
  const seen = new Set<string>();
  record.aliases = merged.filter((a) => {
    const key = normalizeName(a);
    if (!key || key === normalizeName(record.name) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (input.telegram !== undefined) record.handles.telegram = input.telegram.trim();
  if (input.imessage !== undefined) record.handles.imessage = normalizeHandle("imessage", input.imessage);
  for (const channel of HANDLE_CHANNELS) {
    if (record.handles[channel] === "") delete record.handles[channel];
  }
  if (input.timezone !== undefined) {
    if (timezone) record.timezone = timezone;
    else delete record.timezone;
  }
  if (input.notes !== undefined) record.notes = input.notes.trim();

  // A move writes the new content at the new place, then removes the old file:
  // old content never shows up in the other subtree, and a failed write leaves
  // the record where it was.
  savePersonRecord(record);
  if (movedFrom) {
    try {
      unlinkSync(movedFrom);
    } catch (err) {
      rmSync(record.filePath, { force: true });
      throw err;
    }
  }
  return { record, created };
}

/**
 * Harness-side handle learning: when a sender's display name unambiguously
 * matches exactly one person who has no handle bound for this channel yet,
 * bind the stable id automatically, so people described by name only still
 * get id-stable recognition. A person with a different handle already bound
 * keeps it (a second person may adopt an existing friend's display name).
 *
 * Binding fires on group traffic, so candidates are public records only: a
 * group display-name collision must never mutate a private (DM-only) record.
 * The "already bound?" check still scans private records, so an id owned by a
 * private person is not double-bound onto a same-named public one. Private
 * records never auto-bind; their handles are set via upsert_person from a DM.
 */
export function autoBindHandle(
  channel: string,
  senderId: string,
  senderName: string,
  dirs?: PeopleDirs,
): PersonRecord | undefined {
  try {
    if (!(HANDLE_CHANNELS as readonly string[]).includes(channel)) return undefined;
    // Strict: a record that cannot be read may hold this handle already.
    const all = loadPeople({ includePrivate: true, dirs, strict: true });
    if (findPersonByHandle(all, channel, senderId)) return undefined;
    const person = findPersonByDisplayName(all.filter((p) => !p.isPrivate), senderName);
    if (!person || person.handles[channel]) return undefined;
    person.handles[channel] = normalizeHandle(channel, senderId);
    savePersonRecord(person);
    log.info({ person: person.name, channel, senderId }, "Auto-bound sender handle to person record");
    return person;
  } catch (err) {
    log.warn({ err, channel, senderId }, "autoBindHandle failed");
    return undefined;
  }
}

/**
 * Render group participants as identity-resolved labels for the system prompt,
 * e.g. `John Appleseed (aka: ja, 约翰; appears as "ja 🚀")`. Sender-id groupings
 * from the session registry are joined against the people registry; names that
 * never arrived with an id are matched by name/alias as a fallback.
 */
export function renderParticipantLabels(opts: {
  channelName: string;
  participants: string[];
  participantIds?: Record<string, string[]>;
  people: PersonRecord[];
}): string[] {
  const { channelName, participants, participantIds = {}, people } = opts;
  const labels: string[] = [];
  const covered = new Set<string>();
  const labeledPeople = new Set<PersonRecord>();

  const labelFor = (person: PersonRecord | undefined, namesSeen: string[]): string => {
    const latest = namesSeen[namesSeen.length - 1];
    if (!person) {
      const earlier = namesSeen.slice(0, -1);
      return earlier.length > 0 ? `${latest} (also seen as: ${earlier.join(", ")})` : latest;
    }
    const details: string[] = [];
    if (person.aliases.length > 0) details.push(`aka: ${person.aliases.join(", ")}`);
    if (latest && normalizeName(latest) !== normalizeName(person.name)) {
      details.push(`appears as "${latest}"`);
    }
    // The IANA name only, never a clock reading or a numeric offset: this is
    // part of the prompt-cached system prompt, and anything that moves with
    // the wall clock or DST would invalidate the cache. The live reading rides
    // the message envelope (agent/inbound-markers.ts).
    const zone = personTimeZone(person);
    if (zone) details.push(zone);
    return details.length > 0 ? `${person.name} (${details.join("; ")})` : person.name;
  };

  for (const [senderId, names] of Object.entries(participantIds)) {
    if (names.length === 0) continue;
    for (const n of names) covered.add(n);
    const person =
      findPersonByHandle(people, channelName, senderId) ??
      names.map((n) => findPersonByDisplayName(people, n)).find(Boolean);
    if (person) {
      if (labeledPeople.has(person)) continue;
      labeledPeople.add(person);
    }
    labels.push(labelFor(person, names));
  }

  for (const name of participants) {
    if (covered.has(name)) continue;
    const person = findPersonByDisplayName(people, name);
    if (person) {
      if (labeledPeople.has(person)) continue;
      labeledPeople.add(person);
    }
    labels.push(labelFor(person, [name]));
  }

  return labels;
}

/**
 * One roster line per person: names, aliases and time zone; no handles, no
 * notes. The time zone is its IANA name only: this goes into the cached
 * system prompt.

 */
export function renderPeopleRoster(people: PersonRecord[]): string[] {
  return people.map((p) => {
    const parts = [`- ${p.name}`];
    if (p.aliases.length > 0) parts.push(`aka: ${p.aliases.join(", ")}`);
    const zone = personTimeZone(p);
    if (zone) parts.push(`tz: ${zone}`);
    return parts.join(" — ");
  });
}
