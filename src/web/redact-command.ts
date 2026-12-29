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
  return maskAssignments(maskFlags(redactText(command), false));
}

/** Words about a command (a Bash call's `description`), which can quote its flags. A flag begins a word here: "re-auth flow" is none. */
export function redactDescription(text: string): string {
  return maskAssignments(maskFlags(redactText(text), true));
}

const FLAG_RUN = /[A-Za-z0-9-]+/g;
const FLAG_NAME = /token|password|passwd|secret|api-?key|key|auth/i;
const FLAG_VALUE = /(=|\s+)("[^"]*"|'[^']*'|[^\s'"]+)/y;

/**
 * Masks the value after a secret-ish flag (`--token x`, `-api-key=x`). The
 * flag is a run of letters, digits and dashes from a dash on, with one of the
 * names after that dash; with `wordStart`, only a run that begins with the dash.
 * Read run by run, each once: a pattern trying every dash of a long run as a
 * start takes time that grows with the square of its length, or worse.
 */
function maskFlags(text: string, wordStart: boolean): string {
  let out = "", copied = 0;
  FLAG_RUN.lastIndex = 0;
  for (let run = FLAG_RUN.exec(text); run; run = FLAG_RUN.exec(text)) {
    const dash = wordStart ? (run[0].startsWith("-") ? 0 : -1) : run[0].indexOf("-");
    if (dash < 0 || !FLAG_NAME.test(run[0].slice(dash + 1))) continue;
    FLAG_VALUE.lastIndex = FLAG_RUN.lastIndex;
    const value = FLAG_VALUE.exec(text);
    if (!value) continue;
    out += `${text.slice(copied, FLAG_RUN.lastIndex)}${value[1]}${MASK}`;
    copied = FLAG_RUN.lastIndex = FLAG_VALUE.lastIndex;
  }
  return out + text.slice(copied);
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
  // The leading folders are tried only where their run begins: tried at every character, a long run costs the square of its length.
  out = out.replace(/(?:(?<![^\s'"=])[^\s'"=]*\/)?memory\/private(?:\/[^\s'"]*)?/g, "<private>");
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
