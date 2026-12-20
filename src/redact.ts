/**
 * One definition of "this field holds a credential", shared by every surface
 * that can render a value an operator put in `config.json`:
 *
 * - `configIssues` (`config.ts`), rendered by `tomo status`, the `tomo config`
 *   banner, and `assertConfigValid()`'s throw, which `start.ts`
 *   `console.error`s (under launchd, into `~/.tomo/logs/launchd.err.log`). A
 *   mistyped `allowlist` would otherwise stringify the whole
 *   `channels.telegram` entry, bot token included.
 * - pino's structured records, where a `log.info({ channel }, …)` would ship a
 *   token to the log file.
 *
 * `configIssues` uses `redactSecretValue` / `redactSecrets`: the operator has
 * to tell which token is wrong, so the last four characters survive. The log
 * gets `[Redacted]` (pino's default censor) from `redactLogRecord` and the
 * short literal-path ladder `LOG_REDACT_PATHS`.
 */
import { scrubKnownSecrets } from "./credentials/redactor.js";

/**
 * Words that make a field a credential when they appear as a whole segment of
 * its name. Segment, not substring: `tokens` is not a `token`. Substring
 * matching would redact the `tokens` field of every "Run completed" line
 * (`"in:1234 out:567"`), `inputTokens`, `maxTokens` and
 * `contextBreakdown[].tokens`.
 *
 * `token` has no plural here: no credential is named with one (the OAuth store
 * uses `accessToken` / `refreshToken`), while every token count is plural.
 * `credentials` and `secrets` do name the thing itself.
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

/**
 * Words that make a name a measurement of a credential rather than the
 * credential: `tokenCount` splits to `token` + `count`, so segment matching
 * alone would redact it.
 *
 * Only unambiguous metric nouns. `used`, `max` and `min` are not here:
 * `tokenUsed` could name the credential that was used, and `maxTokens` is
 * already excluded by segment matching.
 */
const COUNT_WORDS = ["count", "counts", "length", "size", "limit", "total", "usage", "budget", "remaining"];

/**
 * Qualifiers that turn a `…Key` name into a credential.
 *
 * A bare `key` is not one: `key`, `sessionKey`, `storeKey`, `channelKey` and
 * `chatKey` are routing identifiers (`key` is the session key in many
 * `log.warn({ key, … })` calls), and redacting them would blank the
 * diagnostics while protecting nothing. No config field is named `key`, and
 * every credential-shaped one (`apiKey`, `clientSecret`, `token`) is covered
 * by `SECRET_WORDS` or a qualifier below.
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

/**
 * Shortest value that may keep its tail. Below this, the last four characters
 * are a large share of the secret rather than a fingerprint (four of five is
 * 80%). Real credentials (a Telegram bot token, an `sk-…` key, an OAuth
 * bearer) are far longer.
 */
const MIN_LENGTH_TO_KEEP_TAIL = 12;

/**
 * Render a secret so it can be identified but not used: `***` plus the last
 * four characters (see MIN_LENGTH_TO_KEEP_TAIL). Non-scalars collapse to a
 * bare `***`.
 */
export function redactSecretValue(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "***";
  const text = String(value);
  return text.length >= MIN_LENGTH_TO_KEEP_TAIL ? `***${text.slice(-4)}` : "***";
}

/**
 * Deep-copy `value`, replacing every secret-named field with
 * `redactSecretValue`. Other fields are kept verbatim: a config issue shows
 * the operator what they typed.
 *
 * `fieldName` names the value itself, for when the whole value is the secret
 * (`groupSecret: 42`).
 */
export function redactSecrets(value: unknown, fieldName?: string): unknown {
  return walk(value, fieldName, { censor: redactSecretValue, scrubStrings: false }, new Set(), 0);
}

type Censor = (value: unknown) => unknown;

interface WalkOptions {
  censor: Censor;
  /**
   * Also run the value-shaped rules over string leaves. On for log records and
   * error trees; off for config values, where the operator is being shown what
   * they typed and `configIssues` has its own name-based rule.
   */
  scrubStrings: boolean;
}

/**
 * How deep the walk goes before it substitutes a marker.
 *
 * Without a cap, recursion depth is attacker-controlled: a 60k-deep object (a
 * parsed JSON payload, a linked structure in a tool result) overflows the
 * stack, and the RangeError escapes pino's `formatters.log` hook, which is
 * outside its guarded serialization; an uncaught throw takes the daemon down
 * (process-handlers.ts). Nothing the daemon legitimately logs is near 32 deep.
 */
const MAX_WALK_DEPTH = 32;

/**
 * Longest string leaf scanned by the value-shaped rules. Beyond this the tail
 * passes through without them (stored values are still taken out), to bound
 * the regex cost per log line; a 500-character tool summary is far below it.
 */
const MAX_SCRUBBED_STRING = 8192;

const TOO_DEEP = "[Depth limit]";
const UNREADABLE = "[Unreadable]";

/**
 * Values whose structure lives somewhere other than own enumerable properties.
 * Rebuilding one from its entries would flatten it to `{}`, so they pass
 * through untouched.
 *
 * Everything else is walked, including class instances: in
 * `{ mcp: { client: someInstanceWithAToken } }`, `JSON.stringify` emits the
 * instance's own enumerable `token`.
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
 * Own enumerable entries, tolerating an object that fights back.
 *
 * `Object.entries` invokes getters, so one throwing getter would take the
 * whole log call with it. Keys are listed first (no getter invoked) and each
 * property read on its own, so a hostile property costs only itself. Returns
 * null when the object cannot be enumerated (a revoked Proxy); the caller
 * then passes it through to pino's own guarded serialization.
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

/**
 * Shortest string any value-shaped rule can match (a stored value can be
 * shorter; scrubLeaf looks for those first). The issuer prefixes are longer
 * and `CREDENTIAL_SHAPE` requires 8, so a shorter string skips every regex,
 * which covers most of a log record ("1200ms", "$0.0123").
 */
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

/**
 * The one walker behind every redaction surface.
 *
 * Returns the original value, by identity, when nothing changed: a record with
 * nothing to redact is not cloned, and a class instance is not flattened into
 * a plain object.
 */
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
 * Deep-redact a log record: censor secret-named fields at any depth, and run
 * the value-shaped rules over string leaves.
 *
 * String leaves matter as much as field names here. `imsg-rpc.ts` logs
 * child-process RPC params, and a value like
 * `{ dbUrl: "postgres://admin:S3cret@host" }` or
 * `{ header: "Authorization: Bearer sk-ant-…" }` carries the credential under
 * a field name no rule could match.
 *
 * `redact.paths` is a fixed ladder of literal paths, so it can only ever cover
 * the depths someone thought to enumerate. Real leaks are deeper than the
 * ladder: `{ config: { channels: { telegram: { token } } } }` is four levels,
 * an axios-shaped error carries `err.config.headers.Authorization`, and an MCP
 * server entry nests `mcpServers.<name>.headers.Authorization`. This closes
 * the general case.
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
 * Redact a serialized error object: censor secret-named fields at any depth,
 * and scrub every string by value.
 *
 * Errors need their own pass:
 *  - `formatters.log` runs before serializers, so the deep pass sees a raw
 *    `Error` and steps over it;
 *  - `pino.stdSerializers.err` returns an object with a non-`Object` prototype
 *    (as do the entries of `aggregateErrors`), which a plain-object-only
 *    walker would skip, leaving `err.response.data.config.headers
 *    .Authorization` exposed;
 *  - the credential is often in `message` or `stack`, under no key a name
 *    rule could match, and `AggregateError`'s sub-errors carry their own.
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
 * A deliberately short ladder for pino's `redact.paths`: top-level and
 * one-deep, as a cheap layer in front of the hooks. `redactLogRecord` covers
 * plain-object records at any depth and the `err` serializer covers error
 * trees; every name at five depths (115 paths with nested wildcards) costs
 * 25-120x the rest of the redaction per log line, on a logger at `debug` by
 * default. Every layer censors to the same `[Redacted]`.
 */
export const LOG_REDACT_PATHS: string[] = ["Authorization", "authorization", "Cookie", "cookie", "token", "apiKey"]
  .flatMap((field) => [field, `*.${field}`]);

/**
 * Redact credentials out of a free-text string.
 *
 * The field-name rule protects structured data; it cannot protect the pino
 * message, a plain string, which is the largest exposure: `summarizeToolResult`
 * (`agent/tool-summary.ts`) puts the first 500 characters of a tool result
 * into the message, and `summarizeToolInput` does the same for arguments. A
 * `Read ~/.tomo/config.json`, or a command that prints the MCP OAuth token
 * store, would write live credentials into `~/.tomo/logs/tomo.log`, which is
 * world-readable and pasted into bug reports.
 *
 * With no key to match, this matches the shape of the value: issuer-specific
 * formats, plus the `key: value` and `Authorization:` forms that carry them.
 * The key is kept, so the line still reads.
 *
 * Deliberately conservative, a net under the structured redaction: a bare
 * high-entropy string with no recognisable prefix and no key is not matched,
 * because "looks random" would mangle arbitrary tool output.
 */
export function scrubSecretValues(text: string): string {
  if (!text) return text;
  // Values the credential broker holds, which have no recognisable shape.
  let out = scrubKnownSecrets(text);
  for (const [pattern, replacement] of TEXT_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * What a credential looks like when there is no key to identify it: 8+
 * characters containing a digit, or 16+ characters of anything, never ending
 * in punctuation (a sentence keeps its full stop).
 *
 * This gate keeps the rules below off ordinary English: "required",
 * "expired", "meeting" and "endpoint" fail it; a bot token, an `sk-` key and
 * a base64 blob pass.
 */
const CREDENTIAL_SHAPE = "(?:(?=[A-Za-z0-9._~+/=-]*\\d)[A-Za-z0-9._~+/=-]{7,}|[A-Za-z0-9._~+/=-]{15,})[A-Za-z0-9=]";

/** Values that are facts about a credential rather than one. */
const LITERAL_VALUE = "(?:null|true|false|undefined|none|nil|unset|empty|0)\\b";
const NOT_A_SECRET = `(?!${LITERAL_VALUE})`;

/** Field names that introduce a credential in `key: value` text. */
const SECRET_KEY_NAMES = "access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?key|apikey|auth[_-]?token|bot[_-]?token|password|passwd|secret|token";

/** A whole quoted value, by its own quote: the other quote and escaped ones are
 *  part of it. An opening quote follows ":", "=" or a space, never a backslash,
 *  so it ends the value before it, and the scan stays linear. A quote right
 *  after ":" or "=", or with a word right after it, may open the next value; this
 *  one then ended earlier, in a backslash, and the plain rule takes it. */
const VALUE_END = "(?=$|[\\s,;:.)\\]}&|<>'\"`\\\\])";
const NOT_OPENING = "(?<![:=]\\s*)";
const DOUBLE_QUOTED = `"[^"\\\\]*(?:\\\\[^][^"\\\\]*)*${NOT_OPENING}"${VALUE_END}`;
const SINGLE_QUOTED = `'[^'\\\\]*(?:\\\\[^][^'\\\\]*)*${NOT_OPENING}'${VALUE_END}`;

/**
 * Ordered: the specific issuer formats run first, then the header rules, then
 * the generic key/value sweep. A recognised token is replaced as a unit rather
 * than being half-caught by a looser rule.
 */
const TEXT_SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Web access links and bare token-file contents must not enter ordinary
  // logs, which may be readable by other users or shared in bug reports.
  [/\btomo_web_[a-f0-9]{64}\b/g, "***"],
  // Telegram bot token: <numeric bot id>:<35-char secret>. No leading \b: the
  // form that leaks is grammY echoing the URL,
  // `https://api.telegram.org/bot8123456:AAH…/getUpdates`, with no word
  // boundary before the digits. Bounded at 20 digits (real ids are ~10): an
  // unbounded \d{6,} is quadratic (32k digits, 910ms of backtracking).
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
  // JWTs (three base64url segments).
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***"],
  // A credential in a URL's userinfo: `postgres://admin:S3cret@host`. Keeps
  // the scheme and username, drops the password. Connection strings reach the
  // log under ordinary field names (`dbUrl`) no name rule can catch.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s:/@]+@/gi, "$1:***@"],
  // `Authorization: <scheme> <credential>` / `Cookie: <value>`, quoted form.
  // Inside quotes the key is unambiguous, so the whole value goes whatever it
  // looks like.
  [new RegExp(`\\b(Authorization|Cookie|Set-Cookie)(["']?\\s*[:=]\\s*)${DOUBLE_QUOTED}`, "gi"), '$1$2"***"'],
  [new RegExp(`\\b(Authorization|Cookie|Set-Cookie)(["']?\\s*[:=]\\s*)${SINGLE_QUOTED}`, "gi"), "$1$2'***'"],
  // A value that ends in a backslash, where the closing quote reads as escaped.
  [/\b(Authorization|Cookie|Set-Cookie)(["']?\s*[:=]\s*)(["'])[^"']*\3/gi, "$1$2$3***$3"],
  // Unquoted header form. Consumes the scheme plus one token, never to end of
  // line: `curl -H 'Authorization: Bearer …' https://example.com` must keep
  // its URL, and `Authorization: required for this endpoint` must survive
  // untouched, which the credential gate ensures.
  [
    new RegExp(`\\b(Authorization\\s*[:=]\\s*)((?:Bearer|Basic|Digest|Token|Negotiate)\\s+)?${CREDENTIAL_SHAPE}`, "gi"),
    "$1$2***",
  ],
  [new RegExp(`\\b(Cookie\\s*[:=]\\s*)${NOT_A_SECRET}${CREDENTIAL_SHAPE}`, "gi"), "$1***"],
  // `Bearer <token>` / `Basic <token>` standing on their own, in curl commands
  // and error messages that echo a request.
  //
  // Tightly constrained: it sits in front of ordinary English such as
  // "assuming basic features are supported", "Missing token endpoint or
  // client id", "access token expired."
  //   - case-sensitive: `Bearer`/`Basic` are capitalised HTTP schemes;
  //     "basic"/"token" in prose are not.
  //   - no `Token` alternative: rare as a scheme, and as a word it precedes a
  //     noun in many OAuth log lines. A real `Token <credential>` is still
  //     caught by the key/value rule.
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
