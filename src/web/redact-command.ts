import { scrubSecretValues } from "../redact.js";

/** What a redacted value is replaced with. */
export const MASK = "•••";

/**
 * Best effort, defence in depth for an owner-only UI. Masks env assignment
 * values, secret-ish flag values, Authorization and Bearer values, credential
 * shapes and what the log scrubber knows; memory/private paths become
 * `<private>`.
 */
export function redactCommand(command: string): string {
  return maskAssignments(maskFlags(redactText(command), SECRET_FLAG));
}

/** Words about a command (a Bash call's `description`), which can quote its flags. A flag begins a word here: "re-auth flow" is none. */
export function redactDescription(text: string): string {
  return maskAssignments(maskFlags(redactText(text), SECRET_FLAG_WORD));
}

const FLAG = String.raw`(--?[A-Za-z0-9-]*(?:token|password|passwd|secret|api-?key|key|auth)[A-Za-z0-9-]*)(=|\s+)("[^"]*"|'[^']*'|[^\s'"]+)`;
const SECRET_FLAG = new RegExp(FLAG, "gi");
const SECRET_FLAG_WORD = new RegExp(`(?<![A-Za-z0-9-])${FLAG}`, "gi");
function maskFlags(text: string, flags: RegExp): string {
  return text.replace(flags, (_m, flag: string, sep: string) => `${flag}${sep}${MASK}`);
}

function maskAssignments(text: string): string {
  // VAR=value at a command position (line start, after ; && || | ( or `export`).
  return text.replace(/(^|[;&|(]\s*|\bexport\s+|\s)([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g,
    (_m, lead: string, name: string) => `${lead}${name}=${MASK}`);
}

/** The rules that hold for any text; shell-only rules are left out so output keeps its shape. */
export function redactText(text: string): string {
  // The log scrubber masks with "***"; use one mask everywhere in the UI.
  let out = scrubSecretValues(text).replace(/\*\*\*/g, MASK);
  out = out.replace(/(?:[^\s'"=]*\/)?memory\/private(?:\/[^\s'"]*)?/g, "<private>");
  out = out.replace(/(Authorization:\s*)(?:Bearer\s+|Basic\s+)?[^\s'"]+/gi, `$1${MASK}`);
  // Secret-ish URL query parameters: ?token=… &key=… access_token=… sig=…
  out = out.replace(/([?&](?:[A-Za-z0-9_]*?(?:token|key|secret|password|passwd|auth|sig|signature|code)))=([^&\s'"#]+)/gi, `$1=${MASK}`);
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/g, `$1${MASK}`);
  return out.replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|tomo_web_[a-f0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,})/g, MASK);
}

/** Field names whose value is masked whole, whatever it looks like (case-insensitive, any depth). */
const SECRET_KEY = /password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|auth|authorization|credential|cookie|session|private[_-]?key/i;

/**
 * A secret-ish field name masks its value whole; `command` strings go through
 * redactCommand, `description` through redactDescription, others redactText,
 * at any depth. Keys and shape kept; past MAX_DEPTH a value is masked.
 */
export function redactToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const MAX_DEPTH = 8;
  const walk = (value: unknown, key: string, depth: number): unknown => {
    if (key && SECRET_KEY.test(key) && value !== null && value !== undefined && value !== "") return MASK;
    if (typeof value === "string") return key === "command" ? redactCommand(value) : key === "description" ? redactDescription(value) : redactText(value);
    if (!value || typeof value !== "object") return value;
    if (depth > MAX_DEPTH) return MASK;
    if (Array.isArray(value)) return value.map((item) => walk(item, key, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k, depth + 1)]));
  };
  return walk(input, "", 0) as Record<string, unknown>;
}
