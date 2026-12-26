import { classifyTurnError, isContextOverflowError, isUsageLimitError } from "../agent/api-errors.js";
import { providerTrouble } from "../agent/provider-trouble.js";
import type { SdkErrorKind } from "../agent/sdk-signals.js";

/**
 * Whether a failed summary call is worth making again, which decides what a
 * forced compaction does with the stretch (force-compact.ts):
 * - `later`: the account, the provider or the network. The stretch waits, however long.
 * - `never`: this text will be refused every time. The stretch is archived.
 * - `unclear`: anything else, a timeout included. It waits too, but a few
 *   times only (`archiveUnclear`): it may be this stretch that cannot be done.
 */
export type SummaryRetry = "later" | "unclear" | "never";

export class SummaryCallError extends Error {
  constructor(message: string, readonly retry: SummaryRetry, readonly resetsAt?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "SummaryCallError";
  }
}

/** What the SDK said about the call besides its error text. */
export interface SummaryCallEvidence {
  /** The typed error of the last answer or retry. */
  kind?: SdkErrorKind;
  /** HTTP status of the failure. */
  status?: number;
  /** The account's limit refused it. */
  limited?: boolean;
  /** When that limit resets (ms epoch). */
  resetsAt?: number;
}

const LATER_KINDS: ReadonlySet<SdkErrorKind> = new Set<SdkErrorKind>([
  "overloaded", "server_error", "billing_error", "authentication_failed",
  "oauth_org_not_allowed", "account_on_hold", "verification_required", "cloud_credential_error",
]);

export function summaryRetryOf(detail: string, { kind, status, limited }: SummaryCallEvidence = {}): SummaryRetry {
  if (isContextOverflowError(detail) || status === 413 || kind === "max_output_tokens") return "never";
  const cls = classifyTurnError(detail, kind);
  if (cls === "safeguard") return "never";
  if (limited || cls !== "other" || (kind && LATER_KINDS.has(kind))) return "later";
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return "later";
  return providerTrouble(detail) ? "later" : "unclear";
}

/** The CLI's error lines run to about 200 characters. */
const MAX_ERROR_LINE_CHARS = 300;

/**
 * Whether a call's answer is an error line. A summary of a day of debugging may
 * open with the same words, so only a short text counts, or an API error with
 * its JSON body.
 */
export function isErrorLine(text: string): boolean {
  const s = text.trim();
  if (/^API Error: \d{3} \{/i.test(s)) return true;
  return s.length <= MAX_ERROR_LINE_CHARS
    && (/^(API Error|Prompt is too long|Error:|Failed to authenticate|Not logged in)/i.test(s) || isUsageLimitError(s));
}

/** A summary that is an error line in place of an answer, as the failure it is; null for a real one. */
export function errorInPlaceOfSummary(summary: string): SummaryCallError | null {
  const s = summary.trim();
  return isErrorLine(s) ? new SummaryCallError(`summary call returned an error text: ${s.slice(0, 200)}`, summaryRetryOf(s)) : null;
}
