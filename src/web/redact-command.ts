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
  return maskedByEither(command, plainCommand(command, false), shellCommand(command, false));
}

/** Words about a command (a Bash call's `description`), which can quote its flags. A flag begins a word here: "re-auth flow" is none. */
export function redactDescription(text: string): string {
  return maskedByEither(text, plainCommand(text, true), shellCommand(text, true));
}

/** The rules that hold for any text; shell-only rules are left out so output keeps its shape. */
export function redactText(text: string): string {
  return maskedByEither(text, plainText(text), widerText(text));
}

/*
 * Two readings of the same text, and what either masks is masked.
 *
 * The plain one takes a value to be one quoted string or one bare word. The
 * other reads a value as the shell does, and knows more spellings of a URL's
 * password, a JWT and the private folder. Each is right where the other is
 * not, and neither is rewritten to cover the other: a rule that masks more
 * changes the text the rules after it read, so a wider rule in the plain
 * reading could uncover what it masks today. Joined here, a secret one
 * reading hides stays hidden, whatever the other makes of the text around it.
 */
const plainCommand = (text: string, wordStart: boolean) => maskAssignments(maskFlags(plainText(text), wordStart, FLAG_VALUE), ASSIGNMENT);
const shellCommand = (text: string, wordStart: boolean) => maskAssignments(maskFlags(redactText(text), wordStart, SHELL_FLAG_VALUE, CONTINUED), SHELL_ASSIGNMENT);

const HIDDEN = /•••|<private>/g;
interface Span { start: number; end: number; as: string }

/** Where `masked` stands for part of `text`: the spans between the pieces of `text` it kept. Undefined when it is not `text` with spans replaced. */
function hiddenSpans(text: string, masked: string): Span[] | undefined {
  const kept = masked.split(HIDDEN), marks = masked.match(HIDDEN) ?? [];
  if (!text.startsWith(kept[0]!)) return undefined;
  const spans: Span[] = [];
  let at = kept[0]!.length;
  for (let i = 1; i < kept.length; i++) {
    // The last piece is the text's end; the ones before it, the first place each can be.
    const found = i === kept.length - 1 ? (text.endsWith(kept[i]!) ? text.length - kept[i]!.length : -1) : text.indexOf(kept[i]!, at);
    if (found < at) return undefined;
    spans.push({ start: at, end: found, as: marks[i - 1]! });
    at = found + kept[i]!.length;
  }
  return spans;
}

/** `text` with everything masked that `a` or `b` masks of it. */
function maskedByEither(text: string, a: string, b: string): string {
  if (a === b || b === text) return a;
  if (a === text) return b;
  const inA = hiddenSpans(text, a), inB = hiddenSpans(text, b);
  // Not expected (every rule replaces a span of the text); the plain reading alone, then.
  if (!inA || !inB) return a;
  let out = "", masked = 0, any = false;
  for (const span of [...inA, ...inB].sort((x, y) => x.start - y.start || y.end - x.end)) {
    // Reaching into what is masked already: one mask covers both.
    if (any && (span.start < masked || span.end <= masked)) { masked = Math.max(masked, span.end); continue; }
    out += text.slice(masked, span.start) + span.as;
    masked = span.end;
    any = true;
  }
  return out + text.slice(masked);
}

const FLAG_RUN = /[A-Za-z0-9-]+/g;
const FLAG_NAME = /token|password|passwd|secret|api-?key|key|auth/i;
const FLAG_VALUE = /(=|\s+)("[^"]*"|'[^']*'|[^\s'"]+)/y;
const ASSIGNMENT = /(^|[;&|(]\s*|\bexport\s+|\s)([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g;

const QUOTED = String.raw`(?:"[^"]*"|'[^']*')`;
// A quote before a blank, a command's end or the text's end closes a string that began earlier: it opens nothing.
const OPENS = String.raw`(?!["'](?:[\s;&|)]|$))`;
/**
 * A value as the shell reads the word. Quoted and bare pieces run together
 * are one value (`'a'b"c"`), and a quote that never closes takes the rest of
 * the text (a command cut off inside a quoted secret). `bare`: the characters
 * a piece outside quotes may hold; `plain`: a value that opens outside quotes.
 * That one ends at its first quote: inside a quoted string
 * (`"…?a=1&page=2" -o f`) the quote closes that string, and read as an
 * opening one it would take the rest of the command.
 */
const shellWord = (bare: string, plain: string) => `(${QUOTED}(?:${OPENS}${QUOTED}|${bare}+)*(?:${OPENS}["'][^]*)?|["'](?=\\S)[^]*|${plain})`;
const SHELL_FLAG_WORD = shellWord(String.raw`[^\s'"]`, String.raw`[^\s'"]+`);
const SHELL_FLAG_VALUE = new RegExp(String.raw`(=|\s+)${SHELL_FLAG_WORD}`, "y");
// Past a backslash that ends the line: the blanks (and further such backslashes) up to the next word, and that word,
// unless it is a flag or an assignment of its own: not this flag's value, and read by its own rule.
const CONTINUED = new RegExp(String.raw`(\r?\n(?:[^\S\n]|\\\r?\n)*)(?!-|[A-Za-z_][A-Za-z0-9_]*=)${SHELL_FLAG_WORD}`, "y");
const SHELL_ASSIGNMENT = new RegExp(String.raw`(^|[;&|(]\s*|\bexport\s+|\s)([A-Za-z_][A-Za-z0-9_]*)=${shellWord(String.raw`[^\s;&|)'"]`, String.raw`[^\s;&|)]*`)}`, "g");

/**
 * Masks the value after a secret-ish flag (`--token x`, `-api-key=x`). The
 * flag is a run of letters, digits and dashes from a dash on, with one of the
 * names after that dash; with `wordStart`, only a run that begins with the dash.
 * Read run by run, each once: a pattern trying every dash of a long run as a
 * start takes time that grows with the square of its length, or worse.
 * `continued`: what a value ending in a backslash at a line's end goes on with
 * (the shell reads on, so the next line begins with the value, or the rest of it).
 */
function maskFlags(text: string, wordStart: boolean, valueAt: RegExp, continued?: RegExp): string {
  let out = "", copied = 0;
  FLAG_RUN.lastIndex = 0;
  for (let run = FLAG_RUN.exec(text); run; run = FLAG_RUN.exec(text)) {
    const dash = wordStart ? (run[0].startsWith("-") ? 0 : -1) : run[0].indexOf("-");
    if (dash < 0 || !FLAG_NAME.test(run[0].slice(dash + 1))) continue;
    valueAt.lastIndex = FLAG_RUN.lastIndex;
    const value = valueAt.exec(text);
    if (!value) continue;
    out += `${text.slice(copied, FLAG_RUN.lastIndex)}${value[1]}${MASK}`;
    copied = valueAt.lastIndex;
    if (continued && value[2]!.endsWith("\\")) {
      continued.lastIndex = copied;
      const more = continued.exec(text);
      if (more?.[2]) { out += `${more[1]}${MASK}`; copied = continued.lastIndex; }
    }
    FLAG_RUN.lastIndex = copied;
  }
  return out + text.slice(copied);
}

function maskAssignments(text: string, assignment: RegExp): string {
  // VAR=value at a command position (line start, after ; && || | ( or `export`).
  return text.replace(assignment, (_m, lead: string, name: string) => `${lead}${name}=${MASK}`);
}

/** What the log scrubber's wider rules and the private folder's other spellings mask. */
function widerText(text: string): string {
  // Any spelling the file system or a URL reads as the same folder: either case, `%2F` for a slash, `//`, `/./`.
  // The whole word goes, from its leading folders (tried only where their run begins) to its end.
  return scrubSecretValues(text).replace(/\*\*\*/g, MASK)
    .replace(/(?:(?<![^\s'"=])[^\s'"=]*?(?:\/|%2f))?memory(?:\/|%2f)(?:\.?(?:\/|%2f))*private[^\s'"]*/gi, "<private>");
}

function plainText(text: string): string {
  // The log scrubber masks with "***"; use one mask everywhere in the UI.
  let out = scrubSecretValues(text, "first").replace(/\*\*\*/g, MASK);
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
