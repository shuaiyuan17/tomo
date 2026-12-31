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

export interface CostPlacesDeps {
  reader: LedgerReader;
  /** The first local date of the report: older month files are not read to place its rows. */
  from: string;
  owner: OwnerConfig | undefined;
  /** The key the owner's conversation is under today (it can be a chat's own). */
  ownerKey: string | undefined;
  /** Deleted ones too; null: the list cannot be read. */
  spaces: Space[] | null;
  groupTitle: (key: string) => string;
  /** Whom each task with a record reports to now. */
  taskParents: () => ReadonlyMap<string, string>;
}

/**
 * Where each ledger row's cost counts: the conversation it ran in, and for a
 * sub-session's row the one it belonged to when it was written. Rows from
 * before that was recorded go by the task's record, and once that is deleted
 * by the turn that passed on its report, which ran in the owning conversation.
 */
export class CostPlaces {
  private readonly byKey = new Map<string, PlaceLabel>();
  private readonly spaces: Map<string, Space>;
  private parents: ReadonlyMap<string, string> | undefined;
  private relays: Map<string, { ts: number; key: string }[]> | undefined;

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
    if (ownerKey !== undefined && id === this.describe(ownerKey).id) return true;
    for (const rows of [...reader.rows(reader.files()), reader.backfillRows()]) {
      for (const row of rows) if (this.placeOf(row).id === id) return true;
    }
    return false;
  }

  private starterOf(row: CostRow): string | undefined {
    if (row.parentKey !== undefined || row.taskId === undefined) return row.parentKey;
    this.parents ??= this.deps.taskParents();
    const recorded = this.parents.get(row.taskId);
    if (recorded !== undefined) return recorded;
    const relays = (this.relays ??= this.readRelays()).get(row.taskId);
    // The next one after the row is nearest to who had the task then; a move between the two is not known.
    return (relays?.find((relay) => relay.ts >= row.ts) ?? relays?.at(-1))?.key;
  }

  private readRelays(): Map<string, { ts: number; key: string }[]> {
    const { reader, from } = this.deps;
    const first = addDays(from, -1).slice(0, 7);
    const relays = new Map<string, { ts: number; key: string }[]>();
    for (const rows of reader.rows(reader.files().filter((file) => file.slice(0, 7) >= first))) {
      for (const row of rows) {
        if (row.source !== "task-relay" || row.taskId === undefined) continue;
        const list = relays.get(row.taskId);
        if (list) list.push({ ts: row.ts, key: row.sessionKey });
        else relays.set(row.taskId, [{ ts: row.ts, key: row.sessionKey }]);
      }
    }
    return relays;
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
      id: webSessionId(key), kind: space?.coordinator === true ? "project" : "space", label: space?.title ?? "Space",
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
