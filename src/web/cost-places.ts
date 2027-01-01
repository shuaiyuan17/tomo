import type { PlaceLabel } from "../usage/cost-report.js";
import type { CostRow, LedgerReader } from "../usage/ledger-reader.js";
import { addDays } from "../usage/local-time.js";
import { isOwnerHandle, ownerSessionKey, type OwnerConfig } from "../owner.js";
import { isGroupSessionKey, parseRawSessionKey, spaceIdFromSessionKey } from "../sessions/keys.js";
import { isSpaceIcon } from "../spaces/limits.js";
import type { Space } from "../spaces/store.js";
import { webSessionId } from "./owner.js";

const OTHER: PlaceLabel = { id: "other", kind: "other", label: "Other conversations" };
const CLEARED: PlaceLabel = { id: "cleared", kind: "cleared", label: "Cleared sub-sessions" };

interface Owned { ts: number; key: string }

export interface CostPlacesDeps {
  reader: LedgerReader;
  /** The first local date of the report: older month files are not read to place its rows. */
  from: string;
  owner: OwnerConfig | undefined;
  /** The key the owner's conversation is under today (it can be a chat's own). */
  ownerKey: string | undefined;
  /** Deleted ones too; null: the list cannot be read. */
  spaces: Space[] | null;
  /** Empty: it has none. */
  groupTitle: (key: string) => string;
  /** Whom each task with a record reports to now. */
  taskParents: () => ReadonlyMap<string, string>;
}

/**
 * Where each ledger row's cost counts: the conversation it ran in, and for a
 * sub-session's row the one it belonged to when it was written. Rows from
 * before that was recorded are placed by what came after them (starterOf).
 */
export class CostPlaces {
  private readonly byKey = new Map<string, PlaceLabel>();
  private readonly spaces: Map<string, Space>;
  private parents: ReadonlyMap<string, string> | undefined;
  private owners: Map<string, Owned[]> | undefined;

  constructor(private readonly deps: CostPlacesDeps) {
    this.spaces = new Map((deps.spaces ?? []).map((space) => [space.id, space]));
  }

  readonly placeOf = (row: CostRow): PlaceLabel => {
    const key = row.source === "task" ? this.starterOf(row) : row.sessionKey;
    if (key === undefined) return CLEARED;
    let place = this.byKey.get(key);
    if (!place) this.byKey.set(key, place = this.describe(key));
    return place;
  };

  /** Whether `id` is a place at all: one there is, or one anything in the ledger was ever spent in. */
  has(id: string): boolean {
    if (id === OTHER.id || id === CLEARED.id) return true;
    const { ownerKey, reader } = this.deps;
    const keys = new Set(this.taskParents().values());
    if (ownerKey !== undefined) keys.add(ownerKey);
    for (const rows of [...reader.rows(reader.files()), reader.backfillRows()]) {
      for (const row of rows) {
        const key = row.source === "task" ? row.parentKey : row.sessionKey;
        if (key !== undefined) keys.add(key);
      }
    }
    return [...keys].some((key) => this.describe(key).id === id);
  }

  /**
   * An old row goes by the first thing written after it that says who had the
   * task: a row that names its owner, or the turn that passed on its report.
   * The record says who has it now, which a move since would make wrong.
   */
  private starterOf(row: CostRow): string | undefined {
    if (row.parentKey !== undefined || row.taskId === undefined) return row.parentKey;
    const known = (this.owners ??= this.readOwners()).get(row.taskId);
    return known?.find((each) => each.ts >= row.ts)?.key ?? this.taskParents().get(row.taskId) ?? known?.at(-1)?.key;
  }

  private taskParents(): ReadonlyMap<string, string> {
    return this.parents ??= this.deps.taskParents();
  }

  /** Who had each task, and until when at least: the last sign of each stretch with one owner, oldest first. */
  private readOwners(): Map<string, Owned[]> {
    const { reader, from } = this.deps;
    const first = addDays(from, -1).slice(0, 7);
    const owners = new Map<string, Owned[]>();
    for (const rows of reader.rows(reader.files().filter((file) => file.slice(0, 7) >= first))) {
      for (const row of rows) {
        const key = row.source === "task-relay" ? row.sessionKey : row.parentKey;
        if (key === undefined || row.taskId === undefined) continue;
        const list = owners.get(row.taskId);
        if (list) list.push({ ts: row.ts, key });
        else owners.set(row.taskId, [{ ts: row.ts, key }]);
      }
    }
    for (const [taskId, list] of owners) {
      list.sort((a, b) => a.ts - b.ts);
      owners.set(taskId, list.filter((each, i) => each.key !== list[i + 1]?.key));
    }
    return owners;
  }

  private describe(key: string): PlaceLabel {
    const { owner, ownerKey, groupTitle } = this.deps;
    if (key === ownerKey || (owner && this.isOwners(key, owner))) {
      return { id: webSessionId(owner ? ownerSessionKey(owner) : key), kind: "main", label: "Main conversation" };
    }
    if (isGroupSessionKey(key)) return { id: webSessionId(key), kind: "group", label: groupTitle(key), groupKey: key };
    const spaceId = spaceIdFromSessionKey(key);
    if (spaceId === undefined) return OTHER;
    const space = this.spaces.get(spaceId);
    return {
      id: webSessionId(key), kind: space?.coordinator === true ? "project" : "space", label: space?.title ?? "",
      ...(isSpaceIcon(space?.icon) ? { icon: space.icon } : {}), ...(space?.archivedAt !== undefined ? { deleted: true as const } : {}),
    };
  }

  /** The owner's own conversation, also under the key of a chat of his from before it had one of its own. */
  private isOwners(key: string, owner: OwnerConfig): boolean {
    if (key === ownerSessionKey(owner)) return true;
    const raw = parseRawSessionKey(key);
    return raw !== undefined && isOwnerHandle(owner, raw.channelName, raw.chatId);
  }
}
