import { SHELF_QUOTE_MAX } from "../../src/shelf/quote.js";

/** A selection and where it is, in pixels from the corner of the box it is in. */
export interface Selected { text: string; rect: { left: number; top: number; right: number; bottom: number } }

/**
 * What a message from a Shelf page's frame says is selected in it: null for
 * nothing, undefined for a message that is not this one (ignored). The page's
 * own script can send it too, so it is a claim: plain text, bounded, that
 * only puts a button up. The caller has checked that it came from that frame.
 */
export function frameSelection(data: unknown): Selected | null | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { type, text, rect } = data as { type?: unknown; text?: unknown; rect?: unknown };
  if (type !== "tomo-shelf-selection" || typeof text !== "string" || text.length > SHELF_QUOTE_MAX + 1) return undefined;
  if (!text.trim()) return null;
  if (typeof rect !== "object" || rect === null) return undefined;
  const { left, top, right, bottom } = rect as Record<string, unknown>;
  if (!isPlace(left) || !isPlace(top) || !isPlace(right) || !isPlace(bottom)) return undefined;
  return { text, rect: { left, top, right, bottom } };
}

const isPlace = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e7;
