import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { isEnoent, writeFileAtomicSync } from "./fs-utils.js";
import { defaultRuntimePaths } from "./runtime-paths.js";
import { log } from "./logger.js";
import { canonicalTimeZone, validTimeZone } from "./timezone.js";
import { normalizeImessageHandle } from "./sessions/keys.js";
import { isInstructionFileName } from "./agent/owner-instructions.js";

/**
 * People registry: one markdown file per person, `key: value` frontmatter and
 * notes. The harness resolves group senders against it (channel ids first,
 * then names and aliases), so recognition does not depend on the model.
 * `memory/people/` is visible everywhere; `memory/private/people/` is DM-only,
 * kept out of group prompts here and blocked by the group file guard.
 */

export interface PersonRecord {
  name: string;
  /** Alternate names / nicknames, any language. */
  aliases: string[];
  /** channel name → stable sender id (telegram user id, imessage address). */
  handles: Record<string, string>;
  /** As the file spells it; validated where used (`personTimeZone`), so a bad value costs only itself. */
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

/** As the channel normalizes sender ids; iMessage through `normalizeImessageHandle`, others trimmed. */
export function normalizeHandle(channel: string, value: string): string {
  return channel === "imessage" ? normalizeImessageHandle(value) : value.trim();
}

/**
 * For legacy values the shared normalizer leaves alone, only when that yields
 * an unambiguous `+<8-15 digits>`: never bare digits (`urn:biz:1234-abc`).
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
    const [, rawKey, value] = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line.trim()) ?? [];
    if (rawKey === undefined || value === undefined) continue;
    const key = rawKey.toLowerCase();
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
 * `loadPeople` runs per message: one log line per broken file and reason,
 * cleared on a good load so a file broken again is reported again.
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

/**
 * Group callers must pass `includePrivate: false`. `strict`: throw on an
 * unreadable directory or record (a partial roster would mean "gone").
 * Malformed records are skipped either way.
 */
export function loadPeople(opts: { includePrivate: boolean; dirs?: PeopleDirs; strict?: boolean }): PersonRecord[] {
  const dirs = opts.dirs ?? defaultPeopleDirs();
  const budget = { remaining: MAX_PEOPLE_FILES };
  const strict = !!opts.strict;
  const records = loadDir(dirs.publicDir, false, budget, strict);
  if (opts.includePrivate) records.push(...loadDir(dirs.privateDir, true, budget, strict));
  return records;
}

/**
 * One registry read shared by every consumer on one inbound message.
 * Request-scoped, not a cache, so no later turn sees a stale record. Reads the
 * widest scope lazily and filters the narrower one (public records are read
 * first, so it equals `loadPeople({ includePrivate: false })`).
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

/** The longest name or alias stored, in characters: a name, not a paragraph. */
const PERSON_NAME_MAX_CHARS = 100;
/** Control characters (line breaks included), the Unicode line and paragraph separators, and the bidi embeddings, overrides and isolates. */
const NAME_BREAKING_RE = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu;

/**
 * A name or alias as it is stored: on one line, without characters that
 * reorder the text around it, trimmed. Names reach every prompt's roster and
 * may be written from a group's turn, so a newline there would start a line
 * of the prompt's own. Throws over {@link PERSON_NAME_MAX_CHARS}.
 */
function cleanPersonName(text: string): string {
  const clean = text.replace(NAME_BREAKING_RE, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length > PERSON_NAME_MAX_CHARS) {
    throw new Error(`"${chars.slice(0, 20).join("")}…" is longer than ${PERSON_NAME_MAX_CHARS} characters: a name or alias is a name; put the rest in notes.`);
  }
  return clean;
}

/**
 * Exact first, then with decorations stripped; each stage needs a unique
 * match, and an exact ambiguity does not fall through. upsertPerson stays
 * exact so it never fuzzy-edits the wrong record.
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

/** The one gate every surface goes through; an unusable identifier is dropped (logged once). */
export function personTimeZone(person: PersonRecord | undefined): string | undefined {
  if (!person?.timezone) return undefined;
  return validTimeZone(person.timezone, { person: person.name, file: person.filePath });
}

/** `people` decides the scope: a group passes public records only, so a private one never gives a group a time zone. */
export function resolveSenderTimeZone(
  people: PersonRecord[],
  channel: string,
  senderName: string,
  senderId?: string,
): string | undefined {
  return personTimeZone(resolveSender(people, channel, senderName, senderId));
}

/** The name on a group sender's people record, when it is not their display name: `ja 🚀` is John Appleseed. */
export function senderCanonicalName(
  people: PersonRecord[],
  channel: string,
  senderName: string,
  senderId?: string,
): string | undefined {
  const person = resolveSender(people, channel, senderName, senderId);
  return person && normalizeName(person.name) !== normalizeName(senderName) ? person.name : undefined;
}

/**
 * The most bytes of a record's file name taken from the name: Linux allows
 * 255 bytes in one, and the atomic write's temp file adds `.<pid>.<uuid>.tmp`
 * to it. A name of 100 characters in a script of 3-byte characters is 300.
 */
const MAX_SLUG_BYTES = 120;

function slugForName(name: string): string {
  let slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  if (Buffer.byteLength(slug) > MAX_SLUG_BYTES) {
    let cut = "";
    for (const char of slug) {
      if (Buffer.byteLength(cut + char) > MAX_SLUG_BYTES) break;
      cut += char;
    }
    slug = cut.replace(/-+$/, "");
  }
  return slug || "person";
}

/** On the message path, racing readers: a truncating write would make the person unrecognised for a moment, or for good on a crash. */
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

/** The canonical IANA name of a time zone given, undefined for none or blank; throws for one that is not a zone. */
function checkedTimeZone(given: string | undefined): string | undefined {
  const rawZone = given?.trim();
  const timezone = rawZone ? canonicalTimeZone(rawZone) : undefined;
  if (rawZone && !timezone) {
    throw new Error(`"${rawZone}" is not a valid IANA time zone identifier (e.g. "Asia/Tokyo", "America/New_York").`);
  }
  return timezone;
}

/** `first` in `dir`, else the first of `<stem>-2.md`, `<stem>-3.md`, … not taken. */
function freeRecordPath(dir: string, first: string, stem: string): string {
  let file = first;
  for (let i = 2; existsSync(join(dir, file)); i++) file = `${stem}-${i}.md`;
  return join(dir, file);
}

/** The given aliases replace or join the old ones, then a renamed record's old name; never its new name, a blank one or one twice. */
function updatedAliases(old: readonly string[], input: UpsertPersonInput, renamedFrom: string | undefined): string[] {
  const merged = input.aliases
    ? (input.replaceAliases ? [...input.aliases] : [...old, ...input.aliases])
    : [...old];
  if (renamedFrom !== undefined) merged.push(renamedFrom);
  const seen = new Set<string>();
  return merged.filter((a) => {
    const key = normalizeName(a);
    if (!key || key === normalizeName(input.name) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Throws on ambiguity, so it never edits the wrong friend. */
export function upsertPerson(
  given: UpsertPersonInput,
  opts: { includePrivate: boolean; dirs?: PeopleDirs; refuseWrite?: (filePath: string) => string | null },
): UpsertPersonResult {
  const dirs = opts.dirs ?? defaultPeopleDirs();
  const name = cleanPersonName(given.name);
  if (!name) throw new Error("The name is empty once control characters are taken out.");
  const input: UpsertPersonInput = { ...given, name, ...(given.aliases ? { aliases: given.aliases.map(cleanPersonName) } : {}) };
  // Strict: a record that cannot be read would not be matched, and this would
  // create a second record for the same person.
  const people = loadPeople({ includePrivate: opts.includePrivate, dirs, strict: true });
  // Checked before anything on disk changes. Rejected rather than
  // stored-and-ignored: the model can correct a tool call at once, while a
  // typo that silently never renders goes unnoticed. Stored canonicalized.
  const timezone = checkedTimeZone(input.timezone);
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
    const slug = slugForName(input.name);
    // Never a name the disk serves as an instruction file (a person called Claude, or "Agentſ", which APFS folds to AGENTS.md):
    // the CLI would read it into the owner's session as instructions.
    const first = isInstructionFileName(`${slug}.md`) ? `${slug}-2.md` : `${slug}.md`;
    record = {
      name: input.name,
      aliases: [],
      handles: {},
      extra: {},
      notes: "",
      filePath: freeRecordPath(dir, first, slug),
      isPrivate: !!input.isPrivate,
    };
    created = true;
  } else if (input.isPrivate !== undefined && input.isPrivate !== record.isPrivate) {
    // Move between public/private subtrees, keeping the filename.
    const dir = input.isPrivate ? dirs.privateDir : dirs.publicDir;
    mkdirSync(dir, { recursive: true });
    movedFrom = record.filePath;
    record.filePath = freeRecordPath(dir, basename(record.filePath), basename(record.filePath, ".md"));
    record.isPrivate = input.isPrivate;
  }

  const previousName = record.name;
  record.name = input.name;
  // On a rename, keep the old canonical name reachable as an alias.
  const renamedFrom = !created && normalizeName(previousName) !== normalizeName(input.name) ? previousName : undefined;
  record.aliases = updatedAliases(record.aliases, input, renamedFrom);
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

  const refusal = opts.refuseWrite?.(record.filePath);
  if (refusal) throw new Error(refusal);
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
 * Binds a sender's stable id when their display name matches exactly one
 * person with no handle on this channel; an existing handle is kept. Group
 * traffic, so only public records bind, but the "already bound?" check scans
 * private ones too. Private records bind only via upsert_person from a DM.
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

/** e.g. `John Appleseed (aka: ja, 约翰; appears as "ja 🚀")`; names that never came with an id match by name. */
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

  const labelFor = (person: PersonRecord | undefined, latest: string, earlier: string[]): string => {
    if (!person) {
      return earlier.length > 0 ? `${latest} (also seen as: ${earlier.join(", ")})` : latest;
    }
    const details: string[] = [];
    if (person.aliases.length > 0) details.push(`aka: ${person.aliases.join(", ")}`);
    if (latest && normalizeName(latest) !== normalizeName(person.name)) {
      details.push(`appears as "${latest}"`);
    }
    // The IANA name only: anything that moves with the clock would break the
    // prompt cache. The live reading rides the message envelope.
    const zone = personTimeZone(person);
    if (zone) details.push(zone);
    return details.length > 0 ? `${person.name} (${details.join("; ")})` : person.name;
  };

  for (const [senderId, names] of Object.entries(participantIds)) {
    const latest = names.at(-1);
    if (latest === undefined) continue;
    for (const n of names) covered.add(n);
    const person =
      findPersonByHandle(people, channelName, senderId) ??
      names.map((n) => findPersonByDisplayName(people, n)).find(Boolean);
    if (person) {
      if (labeledPeople.has(person)) continue;
      labeledPeople.add(person);
    }
    labels.push(labelFor(person, latest, names.slice(0, -1)));
  }

  for (const name of participants) {
    if (covered.has(name)) continue;
    const person = findPersonByDisplayName(people, name);
    if (person) {
      if (labeledPeople.has(person)) continue;
      labeledPeople.add(person);
    }
    labels.push(labelFor(person, name, []));
  }

  return labels;
}

/** Names, aliases and IANA zone only (cached system prompt); no handles, no notes. */
export function renderPeopleRoster(people: PersonRecord[]): string[] {
  return people.map((p) => {
    const parts = [`- ${p.name}`];
    if (p.aliases.length > 0) parts.push(`aka: ${p.aliases.join(", ")}`);
    const zone = personTimeZone(p);
    if (zone) parts.push(`tz: ${zone}`);
    return parts.join(" — ");
  });
}
