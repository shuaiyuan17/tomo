/** When a reply block whose send failed is sent once more (TurnRunner's block sink), and how long it waits first. */

import { isNothingSent } from "../channels/types.js";
import { PartialDeliveryError } from "./delivery-pipeline.js";

/** Default pause before re-sending a block the channel says never went out. */
export const DEFAULT_BLOCK_RETRY_DELAY_MS = 1_000;
/** Ceiling on a provider-requested back-off (Telegram 429 `retry_after`). The
 *  re-send runs inside the block's 60s delivery budget. */
const MAX_BLOCK_RETRY_DELAY_MS = 10_000;

/**
 * Is a failed block safe to send once more? Only when the channel says nothing
 * went out (`isNothingSent`): "definite" is not enough, chunk 1 of a long text
 * may be on the phone when chunk 2 is refused.
 */
export function retryableBlockFailure(err: unknown): boolean {
  return !(err instanceof PartialDeliveryError) && isNothingSent(err);
}

/** The provider's own back-off when it gave one (grammY `parameters.retry_after`, seconds). */
export function blockRetryDelay(err: unknown, base: number): number {
  const retryAfter = (err as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.max(base, retryAfter * 1000), MAX_BLOCK_RETRY_DELAY_MS);
  }
  return base;
}
