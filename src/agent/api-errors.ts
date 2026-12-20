import { ownerLocale, ownerT, type Locale, type OwnerText } from "../i18n/index.js";

/** CLI error frames do not always include an HTTP status code. */
export function isSafeguardError(text: string): boolean {
  return /^API Error: [^\r\n]+['’]s safeguards flagged this message\b/i.test(text.trim());
}

/** Which turn's error a chat sees: a reply, a cron job, a continuity heartbeat; `bare` has no prefix. */
export type VisibleErrorKind = "reply" | "cron" | "continuity" | "bare";

/** A failed turn's chat line: prefix, the detail as it came, and a /rewind or sign-in hint where it applies; "en" is also next turn's error note. */
export function formatVisibleError(kind: VisibleErrorKind, detail: string, locale: Locale = ownerLocale()): OwnerText {
  const t = ownerT("notices", locale);
  const error = isSafeguardError(detail) ? t("error.rewindHint", { error: detail })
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
 * Coarse error class for an owner notice (see owner-error-notice.ts). Matched
 * on the strings the CLI actually emits; anything unrecognised is "other".
 */
export type TurnErrorClass = "safeguard" | "auth" | "usage-limit" | "other";

export function classifyTurnError(text: string): TurnErrorClass {
  const trimmed = text.trim();
  if (isSafeguardError(trimmed)) return "safeguard";
  if (/^Failed to authenticate\b|authentication_error|OAuth token (?:has )?expired|Invalid API key|Please run \/login|^API Error: 401\b/i.test(trimmed)) {
    return "auth";
  }
  if (/^You['’]ve hit (?:your )?(?:session )?limit\b/i.test(trimmed)) return "usage-limit";
  return "other";
}

/** A context overflow: the CLI's "Prompt is too long" (local refusals and `· …` variants included) or relayed context-length errors. Triggers a forced compaction. */
export function isContextOverflowError(text: string): boolean {
  const t = text.trim();
  return /^Prompt is too long\b/i.test(t)
    || /^API Error:.*\b(prompt is too long|input is too long for requested model|context[_ ]length|exceeds? (the )?(model'?s? )?context (window|limit))/i.test(t);
}
