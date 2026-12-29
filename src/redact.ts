/**
 * One definition of "this field holds a credential" for every surface that can
 * render a config value: `configIssues` (shown by `tomo status`, `tomo config`
 * and startup's throw), which keeps the last four characters so the operator
 * can tell which token is wrong; and pino records, censored to `[Redacted]` by
 * `redactLogRecord` and the short `LOG_REDACT_PATHS`.
 */
import { scrubKnownSecrets } from "./credentials/redactor.js";

/**
 * Matched as whole segments of a name, not substrings: `tokens` is a count, not
 * a `token`. `token` has no plural (every token count is plural, no credential
 * is), while `credentials` and `secrets` name the thing.
 */
const SECRET_WORDS = [
  "token",
  "secret",
  "secrets",
  "password",
  "passwd",
  "pwd",
  "apikey",
  "authorization",
  "cookie",
  "credential",
  "credentials",
];

/** Metric nouns: `tokenCount` measures a credential. Not `used`/`max`/`min` (`tokenUsed` may be the credential). */
const COUNT_WORDS = ["count", "counts", "length", "size", "limit", "total", "usage", "budget", "remaining"];

/**
 * A bare `key` is not a credential: `sessionKey`, `storeKey` and `key` itself
 * are routing identifiers in many log calls, and redacting them would blank
 * diagnostics while protecting nothing.
 */
const SECRET_KEY_QUALIFIERS = [
  "api",
  "secret",
  "private",
  "access",
  "signing",
  "encryption",
  "auth",
  "client",
  "shared",
  "master",
];

/** Split a field name into lowercase words across camelCase, snake and kebab. */
function nameSegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

export function isSecretFieldName(name: string): boolean {
  const segments = nameSegments(name);
  if (segments.some((word) => COUNT_WORDS.includes(word))) return false;
  if (segments.some((word) => SECRET_WORDS.includes(word))) return true;
  // `key` only counts when something in front of it says which kind.
  const keyAt = segments.lastIndexOf("key");
  const qualifier = keyAt > 0 ? segments[keyAt - 1] : undefined;
  if (qualifier !== undefined && SECRET_KEY_QUALIFIERS.includes(qualifier)) return true;
  // `apikey` written as one word survives the split as one segment, which the
  // SECRET_WORDS check above already caught; this covers `apikeys`.
  return segments.includes("apikeys");
}

/** Below this the last four characters are too large a share of the secret to show. */
const MIN_LENGTH_TO_KEEP_TAIL = 12;

/** `***` plus the last four characters (see MIN_LENGTH_TO_KEEP_TAIL); non-scalars are a bare `***`. */
export function redactSecretValue(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "***";
  const text = String(value);
  return text.length >= MIN_LENGTH_TO_KEEP_TAIL ? `***${text.slice(-4)}` : "***";
}

/** Other fields stay verbatim, so a config issue shows what was typed. `fieldName`: when the whole value is the secret. */
export function redactSecrets(value: unknown, fieldName?: string): unknown {
  return walk(value, fieldName, { censor: redactSecretValue, scrubStrings: false }, new Set(), 0);
}

type Censor = (value: unknown) => unknown;

interface WalkOptions {
  censor: Censor;
  /** On for log records and error trees; off for config values, shown as typed. */
  scrubStrings: boolean;
}

/**
 * Recursion depth is attacker-controlled: a 60k-deep object would overflow the
 * stack inside pino's unguarded `formatters.log` and take the daemon down.
 */
const MAX_WALK_DEPTH = 32;

/** Bounds the regex cost per line; the tail beyond passes the value-shaped rules (stored values are still removed). */
const MAX_SCRUBBED_STRING = 8192;

const TOO_DEEP = "[Depth limit]";
const UNREADABLE = "[Unreadable]";

/**
 * Rebuilt from entries these would flatten to `{}`, so they pass untouched.
 * Class instances are walked: `JSON.stringify` emits their own `token`.
 */
function isOpaque(value: object): boolean {
  return value instanceof Date
    || value instanceof RegExp
    || value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Promise
    || ArrayBuffer.isView(value)
    || value instanceof ArrayBuffer;
}

/**
 * Keys first and each property read alone, so one throwing getter costs only
 * itself. Null when it cannot be enumerated (a revoked Proxy): pino's guarded
 * serialization takes it.
 */
function safeEntries(value: object): Array<[string, unknown]> | null {
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return null;
  }
  const entries: Array<[string, unknown]> = [];
  for (const key of keys) {
    try {
      entries.push([key, (value as Record<string, unknown>)[key]]);
    } catch {
      entries.push([key, UNREADABLE]);
    }
  }
  return entries;
}

/** Shorter strings skip every regex, which covers most of a record ("1200ms"); stored values are checked first. */
const MIN_SCRUBBABLE_LENGTH = 8;

function scrubLeaf(raw: string): string {
  // A plain text search, so over the whole string whatever its length: a stored
  // value can be shorter than the rules' minimum, or cross or pass their limit.
  const value = scrubKnownSecrets(raw);
  if (value.length < MIN_SCRUBBABLE_LENGTH) return value;
  // The limit counts the original characters: a replacement can be longer than
  // what it replaced, and must not push the text after it out of the scan.
  const limit = value === raw ? MAX_SCRUBBED_STRING : Math.max(MAX_SCRUBBED_STRING, scrubKnownSecrets(raw.slice(0, MAX_SCRUBBED_STRING)).length);
  if (value.length <= limit) return scrubSecretValues(value);
  const head = value.slice(0, limit);
  const scrubbed = scrubSecretValues(head);
  return scrubbed === head ? value : scrubbed + value.slice(limit);
}

/** The original, by identity, when nothing changed: nothing cloned, no instance flattened. */
function walk(
  value: unknown,
  fieldName: string | undefined,
  opts: WalkOptions,
  ancestors: Set<object>,
  depth: number,
): unknown {
  if (fieldName !== undefined && isSecretFieldName(fieldName)) return opts.censor(value);
  if (typeof value === "string") return opts.scrubStrings ? scrubLeaf(value) : value;
  if (value === null || typeof value !== "object") return value;
  // `instanceof` and `Array.isArray` throw on a revoked Proxy; anything that
  // cannot be classified passes through to pino's guarded serialization.
  let kind: "error" | "opaque" | "array" | "object";
  try {
    // A raw Error is left alone: pino's `err` serializer (wrapped in logger.ts
    // to come back through here) keys off its prototype, and a copy would
    // lose the stack.
    kind = value instanceof Error
      ? "error"
      : Array.isArray(value)
        ? "array"
        : isOpaque(value) ? "opaque" : "object";
  } catch {
    kind = "opaque";
  }
  if (kind === "error" || kind === "opaque") return value;
  // Ancestors, not everything visited: config and log objects share
  // references (one options object passed twice), and only a node that is its
  // own ancestor is a cycle.
  if (ancestors.has(value)) return "[Circular]";
  if (depth >= MAX_WALK_DEPTH) return TOO_DEEP;
  ancestors.add(value);
  try {
    if (kind === "array") {
      let changed = false;
      const items = (value as unknown[]).map((item) => {
        const next = walk(item, undefined, opts, ancestors, depth + 1);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? items : value;
    }
    const entries = safeEntries(value);
    if (entries === null) return value;
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      const next = walk(item, key, opts, ancestors, depth + 1);
      if (next !== item) changed = true;
      result[key] = next;
    }
    return changed ? result : value;
  } finally {
    ancestors.delete(value);
  }
}

/** pino's default censor, reused so shallow (`redact.paths`) and deep (the
 *  `formatters.log` hook) redaction are indistinguishable in the output. */
const LOG_CENSOR = "[Redacted]";

const LOG_WALK: WalkOptions = { censor: () => LOG_CENSOR, scrubStrings: true };

/** What a value the walker failed on is logged as: never the value itself. */
const REDACTION_FAILED = "[Redaction failed]";

let warnedRedactionFailure = false;

function redactionFailed(err: unknown): void {
  // console, not `log`: importing the logger here would be a cycle.
  if (warnedRedactionFailure) return;
  warnedRedactionFailure = true;
  console.warn("[tomo] log redaction failed; the record's fields are replaced by a placeholder:", err);
}

/**
 * Secret-named fields at any depth, plus the value-shaped rules on string
 * leaves: a credential often sits under a name no rule matches
 * (`{ dbUrl: "postgres://admin:S3cret@host" }`). `redact.paths` covers only
 * the depths someone listed; this closes the general case.
 */
export function redactLogRecord<T>(record: T): T {
  try {
    return walk(record, undefined, LOG_WALK, new Set(), 0) as T;
  } catch (err) {
    // The line still goes out (its message is not part of the record), without what could not be redacted.
    redactionFailed(err);
    return { redaction: REDACTION_FAILED } as T;
  }
}

/**
 * Errors need their own pass: `formatters.log` runs before serializers and
 * sees a raw Error, `stdSerializers.err` returns non-plain objects, and the
 * credential is often in `message` or `stack` (and each AggregateError child).
 */
export function redactSerializedError(value: unknown): unknown {
  try {
    return walk(value, undefined, LOG_WALK, new Set(), 0);
  } catch (err) {
    redactionFailed(err);
    return REDACTION_FAILED;
  }
}

/**
 * Short on purpose: the hooks cover every depth, and a full ladder costs
 * 25-120x the rest of the redaction per line. Every layer censors to
 * `[Redacted]`.
 */
export const LOG_REDACT_PATHS: string[] = ["Authorization", "authorization", "Cookie", "cookie", "token", "apiKey"]
  .flatMap((field) => [field, `*.${field}`]);

/**
 * Credentials in free text, where no field name helps: the log message holds
 * the first 500 characters of a tool's input and result, so a `Read` of
 * config.json would put live tokens in tomo.log. Matches issuer formats and
 * the `key: value` / `Authorization:` forms, keeping the key. Conservative: a
 * bare random-looking string is not matched, or arbitrary output would be
 * mangled.
 */
export function scrubSecretValues(text: string, rules: "all" | "first" = "all"): string {
  if (!text) return text;
  // Values the credential broker holds, which have no recognisable shape.
  let out = scrubKnownSecrets(text);
  for (const [pattern, replacement] of TEXT_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  if (rules === "first") return out;
  for (const [pattern, replacement] of LATER_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Wider forms of rules above, run on what those left. Last, and never in their
 * place: a rule that masks more also changes the text the rules after it
 * read, and one of those can then miss what it used to mask. Run last, they
 * can only mask more. (`rules: "first"` leaves them out, for a caller that
 * joins the two readings itself.)
 */
const LATER_SECRET_PATTERNS: Array<[RegExp, string]> = [
  // A JWT tight against a word before it (`id_eyJ…`), and the segments left of
  // one that ran into another. Once per run, as the JWT rule above.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})([A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, "$1***"],
  [/\*\*\*(?:\.[A-Za-z0-9_-]{8,}){2,}/g, "***"],
  // A URL's password with no username before it (`redis://:pw@host`) or with a
  // slash in it. Digits up to a slash are a port (`http://host:8080/a@b`).
  // Once per run of scheme characters, as the URL rule above.
  [/(?<![a-z0-9+.-])(?=[a-z0-9+.-]*:\/\/[^\s:/@]*:(?!\d+\/)[^\s:@]+@)([a-z0-9+.-]*?)\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s:@]+@/gi, "$1$2:***@"],
];

/**
 * 8+ characters with a digit or 16+ of anything, not ending in punctuation:
 * keeps the rules off ordinary English ("required", "endpoint").
 */
const CREDENTIAL_SHAPE = "(?:(?=[A-Za-z0-9._~+/=-]*\\d)[A-Za-z0-9._~+/=-]{7,}|[A-Za-z0-9._~+/=-]{15,})[A-Za-z0-9=]";

/** Values that are facts about a credential rather than one. */
const LITERAL_VALUE = "(?:null|true|false|undefined|none|nil|unset|empty|0)\\b";
const NOT_A_SECRET = `(?!${LITERAL_VALUE})`;

/** Field names that introduce a credential in `key: value` text. */
const SECRET_KEY_NAMES = "access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|apikey|auth[_-]?token|bot[_-]?token|password|passwd|secret|token";

/** A quoted value ends at its own quote; an opening quote never follows a backslash, so the scan stays linear. */
const VALUE_END = "(?=$|[\\s,;:.)\\]}&|<>'\"`\\\\])";
const NOT_OPENING = "(?<![:=]\\s*)";
const DOUBLE_QUOTED = `"[^"\\\\]*(?:\\\\[^][^"\\\\]*)*${NOT_OPENING}"${VALUE_END}`;
const SINGLE_QUOTED = `'[^'\\\\]*(?:\\\\[^][^'\\\\]*)*${NOT_OPENING}'${VALUE_END}`;

/** Issuer formats first, then headers, then the generic sweep, so a known token is replaced whole. */
const TEXT_SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Web access links and bare token-file contents must not enter ordinary
  // logs, which may be readable by other users or shared in bug reports.
  [/\btomo_web_[a-f0-9]{64}\b/g, "***"],
  // Telegram bot token. No leading \b: grammY echoes it inside `/bot<id>:…`.
  // Bounded at 20 digits: unbounded \d{6,} backtracks quadratically.
  [/\d{6,20}:[A-Za-z0-9_-]{25,}\b/g, "***"],
  // Anthropic / OpenAI style. sk-ant- first so the longer prefix wins.
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, "***"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "***"],
  // GitHub personal-access and app tokens.
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "***"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "***"],
  // Slack.
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "***"],
  // AWS access key id.
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "***"],
  // Google API key.
  [/\bAIza[A-Za-z0-9_-]{35}\b/g, "***"],
  // JWTs (three base64url segments). Looked for once per run of segment
  // characters, and only in a run two more segments follow: tried from every
  // `eyJ` in a long run of them, it costs the square of the run's length.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})([A-Za-z0-9_-]*?)\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "$1***"],
  // A credential in a URL's userinfo: `postgres://admin:S3cret@host`. Keeps
  // the scheme and username, drops the password. Connection strings reach the
  // log under ordinary field names (`dbUrl`) no name rule can catch.
  // A scheme is looked for once per run of scheme characters, and only in a
  // run a `://user:password@` follows: tried from every word in a long dotted
  // or dashed run, it costs the square of the run's length.
  [/(?<![a-z0-9+.-])(?=[a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s:/@]+@)([a-z0-9+.-]*?)\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s:/@]+@/gi, "$1$2:***@"],
  // `Authorization: <scheme> <credential>` / `Cookie: <value>`, quoted form.
  // Inside quotes the key is unambiguous, so the whole value goes whatever it
  // looks like.
  [new RegExp(`\\b(Authorization|Cookie|Set-Cookie)(["']?\\s*[:=]\\s*)${DOUBLE_QUOTED}`, "gi"), '$1$2"***"'],
  [new RegExp(`\\b(Authorization|Cookie|Set-Cookie)(["']?\\s*[:=]\\s*)${SINGLE_QUOTED}`, "gi"), "$1$2'***'"],
  // A value that ends in a backslash, where the closing quote reads as escaped.
  [/\b(Authorization|Cookie|Set-Cookie)(["']?\s*[:=]\s*)(["'])[^"']*\3/gi, "$1$2$3***$3"],
  // Scheme plus one token, never to end of line: a curl command keeps its URL.
  [
    new RegExp(`\\b(Authorization\\s*[:=]\\s*)((?:Bearer|Basic|Digest|Token|Negotiate)\\s+)?${CREDENTIAL_SHAPE}`, "gi"),
    "$1$2***",
  ],
  [new RegExp(`\\b(Cookie\\s*[:=]\\s*)${NOT_A_SECRET}${CREDENTIAL_SHAPE}`, "gi"), "$1***"],
  // Standalone `Bearer`/`Basic`, case-sensitive and with no `Token`
  // alternative, so prose ("basic features", "token endpoint") survives.
  [new RegExp(`\\b(Bearer|Basic) (${CREDENTIAL_SHAPE})`, "g"), "$1 ***"],
  // `"access_token": "..."` — quoted, so the key is unambiguous and the value
  // goes whatever its shape, bar the literals that are facts worth keeping.
  [new RegExp(`\\b(${SECRET_KEY_NAMES})(["']?\\s*[:=]\\s*)(?!"${LITERAL_VALUE})${DOUBLE_QUOTED}`, "gi"), '$1$2"***"'],
  [new RegExp(`\\b(${SECRET_KEY_NAMES})(["']?\\s*[:=]\\s*)(?!'${LITERAL_VALUE})${SINGLE_QUOTED}`, "gi"), "$1$2'***'"],
  [
    new RegExp(`\\b(${SECRET_KEY_NAMES})(["']?\\s*[:=]\\s*)(["'])${NOT_A_SECRET}[^"']*\\3`, "gi"),
    "$1$2$3***$3",
  ],
  // `client_secret=hunter2hunter2`, `token=abc123def456`. Unquoted, so the
  // value has to look like a credential — otherwise "secret: the meeting is
  // at 3" and "authentication token: expired" lose their first word.
  [
    new RegExp(`\\b(${SECRET_KEY_NAMES})(["']?\\s*[:=]\\s*)${NOT_A_SECRET}${CREDENTIAL_SHAPE}`, "gi"),
    "$1$2***",
  ],
];
