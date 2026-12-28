import { ownerLocale, ownerT, type Locale, type OwnerText } from "../i18n/index.js";
import type { SdkErrorKind } from "./sdk-signals.js";
import { defuseAttachmentTags } from "./text-utils.js";

/** CLI error frames do not always include an HTTP status code. */
export function isSafeguardError(text: string): boolean {
  return /^API Error: [^\r\n]+['’]s safeguards flagged this message\b/i.test(text.trim());
}

/** Why Google turned a Gemini call down, when the owner can do something about it. */
export type GeminiRefusal = "key" | "permission" | "quota";
const GEMINI_REFUSALS: readonly GeminiRefusal[] = ["key", "permission", "quota"];

/** Fixed text with the next step, never Google's own words (they may name the key or its project). */
export function geminiRefusalText(refusal: GeminiRefusal, locale: Locale = "en"): OwnerText {
  const t = ownerT("notices", locale);
  switch (refusal) {
    case "key": return t("error.geminiKey");
    case "permission": return t("error.geminiPermission");
    case "quota": return t("error.geminiQuota");
  }
}

/** Which turn's error a chat sees: a reply, a cron job, a continuity heartbeat; `bare` has no prefix. */
export type VisibleErrorKind = "reply" | "cron" | "continuity" | "bare";

/**
 * A failed turn's chat line: prefix, the detail as it came, and a /rewind or
 * sign-in hint where it applies; "en" is also next turn's error note. Every
 * outlet that shows an error takes it from here, so a line of the detail that
 * opens on an attachment tag (an API error quoting a path) is defused here:
 * a send that reads tags would attach the file, and the history reader would
 * show the line as a missing file in place of the words.
 */
export function formatVisibleError(kind: VisibleErrorKind, given: string, locale: Locale = ownerLocale()): OwnerText {
  const detail = defuseAttachmentTags(given);
  const t = ownerT("notices", locale);
  const gemini = GEMINI_REFUSALS.find((refusal) => geminiRefusalText(refusal) === detail);
  const error = gemini ? geminiRefusalText(gemini, locale)
    : isSafeguardError(detail) ? t("error.rewindHint", { error: detail })
    // The CLI's own words say "run /login", which only works in a Telegram or
    // iMessage DM (the web chat sends it to Claude as a message). Replace them
    // rather than append, so the bubble does not contradict itself.
    : isNotLoggedIn(detail) ? t("error.authHint")
    // Other "… · Please run /login" lines (a rejected API key) keep their own
    // words: they name the real problem, which signing in may not fix.
    : needsClaudeLogin(detail) ? t("error.authHintAfter", { error: withoutLoginInstruction(detail) })
    : detail;
  switch (kind) {
    case "reply": return t("error.prefix", { error });
    case "cron": return t("error.cron", { error });
    case "continuity": return t("error.continuity", { error });
    case "bare": return t("error.bare", { error });
  }
}

/** The CLI has no Claude login; narrower than "auth" (a rejected key or a gateway 401 is not fixed by signing in). */
function needsClaudeLogin(text: string): boolean {
  return /^Not logged in\b|Please run \/login\b/i.test(text.trim());
}

/**
 * The detail without the CLI's "Please run /login": in the web chat that is
 * just a message to Claude. The rest (a rejected API key, say) is kept.
 */
export function withoutLoginInstruction(text: string): string {
  return text.replace(/\s*·?\s*Please run \/login\b\.?/gi, "").trim() || text.trim();
}

/** Exactly "no Claude login": the CLI's whole line can be replaced by how to sign in. */
export function isNotLoggedIn(text: string): boolean {
  return /^Not logged in\b/i.test(text.trim());
}

/**
 * The CLI's whole line for an exhausted usage window: "You've hit your limit",
 * "… your session limit", "… your 5-hour limit · resets 10:30pm (…)", "… your
 * monthly spend limit · /usage-credits to raise it". The window's name is one
 * or two words between "your" and "limit", so a window the CLI names later is
 * recognised without a change here. The whole line, ending at "limit" or
 * going on only after the CLI's " · ": a model's reply that begins "You've hit
 * your daily limit on …" is a reply, not this error.
 */
export function isUsageLimitError(text: string): boolean {
  return /^You['’]ve hit your (?:[\w-]+ ){0,2}limit(?: · [^\n]*)?$/i.test(text.trim());
}

/** What the CLI's error frame says by type: its `error` kind, and whether it marked the plan's usage limit. */
export interface TypedApiError {
  kind: SdkErrorKind;
  /**
   * The subscription's plan limit, by the CLI's own mark (`api_error:
   * "usage_limit_reached"` on the frame) or a rejected rate_limit event naming
   * a reset still ahead. A 429 with neither, whose line is not the plan's
   * limit line either, is a short rate limit.
   */
  planLimit?: boolean;
}

/** Typed kinds that pass on their own: the CLI has already retried them (up to CLAUDE_CODE_MAX_RETRIES, honouring retry-after) before the turn failed. */
const TRANSIENT_KINDS: ReadonlySet<SdkErrorKind> = new Set<SdkErrorKind>(["rate_limit", "overloaded", "server_error"]);

/** The CLI's line for a 429 that is not the plan's limit, or a 5xx: "API Error: Request rejected (429) · …", "… Server is temporarily limiting requests …", "API Error: 529 Overloaded. …". */
function isTransientApiError(text: string): boolean {
  return /^API Error: (?:(?:429|5\d\d)\b|Request rejected \(429\)|Server is temporarily limiting requests\b)/i.test(text);
}

/**
 * Coarse error class for an owner notice (see owner-error-notice.ts) and the
 * usage-limit wake. `typed` is what the turn's error frame said by type, when
 * the caller has it (SdkResultError.apiError): the plan mark decides a usage
 * limit, and a `rate_limit` kind without it is a short rate limit, transient
 * like an overload. The text is the fallback, matched on the strings the CLI
 * actually emits. Anything unrecognised is "other".
 */
export type TurnErrorClass = "safeguard" | "auth" | "usage-limit" | "transient" | "other";

export function classifyTurnError(text: string, typed?: TypedApiError): TurnErrorClass {
  const trimmed = text.trim();
  if (isSafeguardError(trimmed)) return "safeguard";
  if (/^Failed to authenticate\b|authentication_error|OAuth token (?:has )?expired|Invalid API key|Please run \/login|^API Error: 401\b/i.test(trimmed)) {
    return "auth";
  }
  if (typed?.planLimit || isUsageLimitError(trimmed)) return "usage-limit";
  if ((typed && TRANSIENT_KINDS.has(typed.kind)) || isTransientApiError(trimmed)) return "transient";
  return "other";
}

/** A context overflow: the CLI's "Prompt is too long" (local refusals and `· …` variants included) or relayed context-length errors. Triggers a forced compaction. */
export function isContextOverflowError(text: string): boolean {
  const t = text.trim();
  return /^Prompt is too long\b/i.test(t)
    || /^API Error:.*\b(prompt is too long|input is too long for requested model|context[_ ]length|exceeds? (the )?(model'?s? )?context (window|limit))/i.test(t);
}
