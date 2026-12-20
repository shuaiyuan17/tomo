/** Inactivity and per-block delivery timeouts for LiveSession turns. */

import { QUERY_TIMEOUT_ERROR_PREFIX } from "./sdk-result.js";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // per send()/steer()

/**
 * How long one block's delivery may take. Separate from the inactivity
 * timeout, which asks whether the model is still working and closes the
 * session; this one asks whether the channel is still taking bytes and fails
 * only this block, so a wedged iMessage send loses its own message and nothing
 * else. Far above a healthy send, far below the inactivity window.
 */
export const DELIVERY_TIMEOUT_MS = 60 * 1000;

/** Reject after `ms` unless `work` settles first. Always clears its timer. */
export async function withDeliveryTimeout(work: Promise<void>, ms: number, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function normalizeTimeoutMs(timeoutMs: number | undefined): number {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : DEFAULT_TIMEOUT_MS;
}

export function formatTimeout(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) {
    const minutes = timeoutMs / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  if (timeoutMs % 1000 === 0) {
    const seconds = timeoutMs / 1000;
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  return `${timeoutMs}ms`;
}

export function queryTimeoutError(timeoutMs: number): string {
  return `${QUERY_TIMEOUT_ERROR_PREFIX} ${formatTimeout(timeoutMs)}`;
}
