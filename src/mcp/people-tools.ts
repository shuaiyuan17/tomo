import { defineTool, textResult } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { z } from "zod";
import { homedir } from "node:os";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { loadPeople, personTimeZone, upsertPerson, type PeopleDirs, type PersonRecord } from "../people.js";
import { ownerInstructionWriteRefusal } from "../agent/owner-instructions.js";
import { shortErrorMessage } from "../error-text.js";

export interface PeopleToolDeps {
  /** False: private records are not listed, matched or created. A getter when a summoned group can change it per turn. */
  includePrivate: boolean | (() => boolean);
  /** Outside the group's visible memory: both tools refuse. */
  hidden?: () => boolean;
  /** Test override for the registry location. */
  dirs?: PeopleDirs;
  /** The workspace the owner's sessions run in, where their instruction files are found. Default: the runtime's. */
  workspaceDir?: string;
}

const NOTES_EXCERPT_CHARS = 500;
const PEOPLE_HIDDEN = "the people registry is not open to this group: the owner's policy for it names the memory folders it sees, and people/ is not one of them.";

/** Validated as every other surface renders them; an unusable value shows as `timezone_invalid` so the model can fix it. */
function timezoneFields(person: PersonRecord): Record<string, string> {
  if (!person.timezone) return {};
  const valid = personTimeZone(person);
  return valid ? { timezone: valid } : { timezone_invalid: person.timezone };
}

/** Keeps routine updates well-formed and matched against existing records, not near-duplicates. */
export function buildPeopleTools(deps: PeopleToolDeps): RuntimeTool[] {
  /** Resolved per call: a summoned-group turn changes the answer mid-session. */
  const workspaceDir = deps.workspaceDir ?? defaultRuntimePaths.workspaceDir;
  const includePrivate = (): boolean =>
    typeof deps.includePrivate === "function" ? deps.includePrivate() : deps.includePrivate;
  return [
    defineTool(
      "list_people",
      [
        "List the people registry: everyone recorded in memory/people/ with their canonical name, aliases/nicknames, bound channel handles, time zone (when set), and a notes excerpt. A record whose stored time zone is not a usable IANA identifier reports it as `timezone_invalid` — the harness ignores such a value everywhere else, so fix it with upsert_person.",
        "",
        "Use it before upsert_person (to check whether a person already exists under another name) and whenever you need to recall who a nickname refers to beyond what the system prompt roster shows.",
      ].join("\n"),
      {},
      async () => {
        if (deps.hidden?.()) return textResult(PEOPLE_HIDDEN, true);
        const people = loadPeople({ includePrivate: includePrivate(), dirs: deps.dirs });
        const listing = people.map((p) => ({
          name: p.name,
          aliases: p.aliases,
          handles: p.handles,
          ...timezoneFields(p),
          ...(p.isPrivate ? { private: true } : {}),
          file: p.filePath,
          notes: p.notes.length > NOTES_EXCERPT_CHARS
            ? `${p.notes.slice(0, NOTES_EXCERPT_CHARS)}… [truncated — read the file for the rest]`
            : p.notes,
        }));
        return textResult(JSON.stringify(listing, null, 2));
      },
      {
        alwaysLoad: true,
        searchHint: "list people registry contacts friends aliases nicknames handles who is",
      },
    ),
    defineTool(
      "upsert_person",
      [
        "Create or update a person record in the people registry. Matches an existing record by `match` (or by `name` when `match` is omitted) against canonical names AND aliases, so updating by nickname works.",
        "",
        "Use whenever you learn identity facts: a new nickname (\"ja is John\"), a person's real name, or notes worth keeping about them. Aliases are merged into the existing list unless `replace_aliases` is set; `notes` replaces the record's freeform body when provided.",
        "",
        "Channel handles (telegram user id, imessage address) are bound automatically by the harness when a matching sender appears in a group chat — but only for public records. Pass `telegram`/`imessage` to correct a wrong binding or to bind a private record's handles (auto-binding never touches private records).",
        "",
        "Set `timezone` when you learn where someone keeps their clock (they moved, they travel, they mention a local time). It makes their local time show up on their incoming messages.",
      ].join("\n"),
      {
        name: z.string().min(1).max(200).describe(
          "Canonical display name for the person. Renames the record when it differs from the matched record's current name (the old name is kept as an alias).",
        ),
        match: z.string().min(1).max(200).optional().describe(
          "Existing name or alias identifying which record to update. Omit to match by `name`. A non-matching value creates a new record under `name`.",
        ),
        aliases: z.array(z.string().min(1).max(200)).max(50).optional().describe(
          "Nicknames / alternate names to add (any language). Merged with existing aliases unless `replace_aliases` is true.",
        ),
        replace_aliases: z.boolean().default(false).describe(
          "Replace the whole alias list with `aliases` instead of merging. Use to remove a wrong alias.",
        ),
        telegram: z.string().max(64).optional().describe(
          "Telegram user id to bind. Pass an empty string to clear the binding.",
        ),
        imessage: z.string().max(200).optional().describe(
          "iMessage handle (phone or email) to bind. Pass an empty string to clear the binding.",
        ),
        timezone: z.string().max(100).optional().describe(
          "IANA region identifier for where this person is, e.g. \"Asia/Tokyo\" or \"America/New_York\" — always Continent/City. Pass an empty string to clear it. Fixed offsets (\"+09:00\"), the Etc/ zones (\"Etc/GMT+8\", \"Etc/UTC\") and the legacy abbreviations (\"EST\", \"UTC\", \"EST5EDT\") are rejected: they carry no daylight-saving rules, so they read an hour wrong for half the year.",
        ),
        notes: z.string().max(20000).optional().describe(
          "Freeform notes body — REPLACES the existing notes entirely, so include anything worth keeping from the old notes (see list_people first).",
        ),
        private: z.boolean().optional().describe(
          "true moves/creates the record under memory/private/people/ (DM-only; invisible to group sessions). Only usable from DM sessions.",
        ),
      },
      async ({ name, match, aliases, replace_aliases, telegram, imessage, timezone, notes, private: isPrivate }) => {
        if (deps.hidden?.()) return textResult(`upsert_person failed: ${PEOPLE_HIDDEN}`, true);
        if (isPrivate !== undefined && !includePrivate()) {
          return textResult("upsert_person failed: the `private` flag can only be used from a DM session.", true);
        }
        try {
          const { record, created } = upsertPerson(
            {
              name,
              match,
              aliases,
              replaceAliases: replace_aliases,
              telegram,
              imessage,
              timezone,
              notes,
              isPrivate,
            },
            // A turn without private records is a group's: no record the owner's CLAUDE.md imports.
            { includePrivate: includePrivate(), dirs: deps.dirs, ...(includePrivate() ? {} : { refuseWrite: (filePath: string) => ownerInstructionWriteRefusal(filePath, workspaceDir, homedir()) }) },
          );
          const summary = {
            name: record.name,
            aliases: record.aliases,
            handles: record.handles,
            ...timezoneFields(record),
            ...(record.isPrivate ? { private: true } : {}),
            file: record.filePath,
          };
          return textResult(`${created ? "Created" : "Updated"} person record:\n${JSON.stringify(summary, null, 2)}`);
        } catch (err) {
          return textResult(`upsert_person failed: ${shortErrorMessage(err)}`, true);
        }
      },
      {
        alwaysLoad: true,
        searchHint: "save person contact friend nickname alias real name remember who someone is",
      },
    ),
  ];
}
