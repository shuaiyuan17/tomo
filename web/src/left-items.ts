import { leftFamily, type LeftFamily } from "./activity.js";
import type { ToolRow } from "./subagent.js";

/** What has a row; a letter is drawn whole (letter.tsx). */
export type RowFamily = Exclude<LeftFamily, "letter">;
/** What a turn left behind, as the rows under its reply (left-behind.tsx): which there are, in what order, and which calls share one. */
export interface LeftItem {
  /** By its first call: a row that takes in more calls of its kind stays the same row, open or closed. */
  key: string;
  family: RowFamily;
  rows: [ToolRow, ...ToolRow[]];
  failed: boolean;
}

/** It went through without an error, and yet the thing its name says is not done (yet). */
const undone = ({ result }: ToolRow) => result?.outcome?.delivery === "held" || !!result?.outcome?.noop;

/** A turn that did more things than this shows those of a kind as one row. */
const MERGE_OVER = 4;

/**
 * One row a call while they are few, by kind once they are many, each where its first call is. Words sent to
 * somebody are never folded into a count, and neither is a call that did not do what its name says: a failed one comes
 * first with its reason, one that was held or changed nothing keeps its own row, which says so.
 * Counted with the failed ones, so a call failing changes no other row.
 */
export function leftItems(calls: readonly ToolRow[]): LeftItem[] {
  const all = calls.flatMap((row) => { const family = leftFamily(row); return family && family !== "letter" ? [{ row, family, failed: row.result?.isError === true }] : []; });
  const merging = all.length > MERGE_OVER;
  const failed: LeftItem[] = [], rest: LeftItem[] = [];
  const shared = new Map<RowFamily, LeftItem>();
  for (const call of all) {
    const own = call.failed || call.family === "send" || undone(call.row);
    const known = !own && merging ? shared.get(call.family) : undefined;
    if (known) { known.rows.push(call.row); continue; }
    const item: LeftItem = { key: call.row.toolUseId, family: call.family, rows: [call.row], failed: call.failed };
    if (call.failed) failed.push(item);
    else { rest.push(item); if (!own) shared.set(call.family, item); }
  }
  return [...failed, ...rest];
}
