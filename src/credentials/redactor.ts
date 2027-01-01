/**
 * Known secret values and their removal from text: a literal match for the
 * accidental leak, not for a command that transforms the value.
 * Dependency-free (the logger uses it). Values are never forgotten in a
 * process: a replaced credential may live on in a child or file.
 */
const secrets = new Map<string, string>();
/** The same, longest value first: replacing a short value inside a longer one
 *  would leave the rest of the longer one in the text. */
let ordered: Array<[string, string]> = [];

/** Shorter values are refused at capture: scrubbing "abc" out of every tool
 *  result would mangle output and tell the model what the value is. */
export const MIN_SECRET_LENGTH = 4;

export function registerSecretValue(value: string, name: string): void {
  if (value.length < MIN_SECRET_LENGTH) return;
  secrets.set(value, name);
  ordered = [...secrets].sort(([a], [b]) => b.length - a.length);
}

/** Back to a fresh process: no values, and not ready until a first load succeeds. */
export function clearSecretValuesForTests(): void {
  secrets.clear();
  ordered = [];
  readiness = initialReadiness();
}

/** What a value is replaced with opens with this, then the credential's name and "]". Text that is read back by its brackets has to know it (sessions/leading-markers.ts). */
export const REDACTED_OPENS = "[REDACTED secret://";

export function scrubKnownSecrets(text: string): string {
  if (secrets.size === 0 || !text) return text;
  let out = text;
  for (const [value, name] of ordered) {
    if (out.includes(value)) out = out.split(value).join(`${REDACTED_OPENS}${name}]`);
  }
  return out;
}

/** Past it, fail closed: the unwalked subtree is replaced. Not a search of serialised JSON, whose escaping breaks the match. */
const MAX_WALK_DEPTH = 32;

export const TOO_DEEP_OUTPUT = "[output withheld: nested too deeply for Tomo's credential redaction to check]";

/** Shape untouched: the CLI keeps the original output when a rewrite mismatches the schema, so reshaping fails open. */
export function scrubDeep<T>(value: T, depth = 0): T {
  if (secrets.size === 0) return value;
  if (typeof value === "string") return scrubKnownSecrets(value) as unknown as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_WALK_DEPTH) return TOO_DEEP_OUTPUT as unknown as T;
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    const next = items.map((item) => scrubDeep(item, depth + 1));
    return next.some((item, i) => item !== items[i]) ? (next as unknown as T) : value;
  }
  // Keys too: a known value can be a key (an env map, a JSON object keyed by token).
  const entries = Object.entries(value as Record<string, unknown>);
  let changed = false;
  const next = entries.map(([key, item]) => {
    const scrubbed = [scrubKnownSecrets(key), scrubDeep(item, depth + 1)] as const;
    if (scrubbed[0] !== key || scrubbed[1] !== item) changed = true;
    return scrubbed;
  });
  if (!changed) return value;
  // Two keys can scrub to the same text; keep both rather than drop one.
  const out: Record<string, unknown> = {};
  for (const [key, item] of next) {
    let name = key;
    for (let n = 2; Object.hasOwn(out, name); n++) name = `${key} #${n}`;
    out[name] = item;
  }
  return out as T;
}

/** Not ready until primeRedaction succeeds; meanwhile the load retries with backoff and every tool output is withheld. */
interface Readiness { retry: (() => Promise<boolean>) | null; nextAt: number; backoffMs: number; inFlight?: Promise<boolean> }
const MIN_BACKOFF_MS = 5_000;
/** Not ready until the first load has succeeded: a restart's load runs in the
 *  background, and output arriving before it returns must not pass unmasked.
 *  `retry: null` = the first load is still running; nothing to retry yet. */
const initialReadiness = (): Readiness => ({ retry: null, nextAt: 0, backoffMs: MIN_BACKOFF_MS });
let readiness: Readiness | null = initialReadiness();
const MAX_BACKOFF_MS = 5 * 60_000;

export function redactionReady(): boolean {
  return readiness === null;
}

/** Marks the redactor not ready; `retry` loads the values again and says whether it worked. */
export function markRedactionNotReady(retry: () => Promise<boolean>, now = Date.now()): void {
  if (readiness?.retry) return;
  readiness = { retry, nextAt: now + MIN_BACKOFF_MS, backoffMs: MIN_BACKOFF_MS };
}

export function markRedactionReady(): void {
  readiness = null;
}

/** Retries the load if it is due. Resolves to whether the redactor is ready. Never throws. */
export async function ensureRedactionReady(now = Date.now()): Promise<boolean> {
  const r = readiness;
  if (!r) return true;
  if (r.inFlight) return r.inFlight;
  if (!r.retry || now < r.nextAt) return false;
  r.inFlight = r.retry().catch(() => false).then((ok) => {
    if (ok) { if (readiness === r) readiness = null; return true; }
    r.backoffMs = Math.min(r.backoffMs * 2, MAX_BACKOFF_MS);
    r.nextAt = Date.now() + r.backoffMs;
    r.inFlight = undefined;
    return false;
  });
  return r.inFlight;
}

export const REDACTION_READY_TIMEOUT_MS = 5_000;

/** Bound the wait for a keychain prompt. A later tool result can join the same pending load. */
export async function waitForRedaction(): Promise<boolean> {
  if (redactionReady()) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ensureRedactionReady(),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), REDACTION_READY_TIMEOUT_MS); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export const WITHHELD_OUTPUT = "[output withheld: Tomo's credential redaction is not ready, so tool output is hidden until it is]";

/** The fail-closed path, so it never throws: an unreadable field or node becomes the notice. */
export function withholdDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return (value ? WITHHELD_OUTPUT : value) as unknown as T;
  // A value can be a number (a PIN, an account number); the type is kept for the schema.
  if (typeof value === "number") return 0 as unknown as T;
  if (typeof value === "bigint") return 0n as unknown as T;
  if (value === null || typeof value !== "object") return value;
  // Past the limit the subtree is not walked, so it is not passed on either.
  if (depth > MAX_WALK_DEPTH) return WITHHELD_OUTPUT as unknown as T;
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) out.push(withholdField(value as unknown as Record<number, unknown>, i, depth));
      return out as unknown as T;
    }
    // Keys can hold a value too. Identifier-like keys are kept, because a tool's
    // output schema needs its field names (stdout, stderr, …); every other key
    // is renamed k0, k1, … in order, skipping names already taken.
    const keys = Object.keys(value);
    const used = new Set(keys.filter((key) => SCHEMA_KEY.test(key)));
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const key of keys) {
      let name = key;
      if (!SCHEMA_KEY.test(key)) {
        while (used.has(`k${n}`)) n++;
        name = `k${n}`;
        used.add(name);
      }
      out[name] = withholdField(value as Record<string, unknown>, key, depth);
    }
    return out as T;
  } catch {
    return WITHHELD_OUTPUT as unknown as T;
  }
}

/** A key withholdDeep keeps: shaped like a schema field name. A credential that
 *  is itself shaped like this and used as a key still passes (accepted). */
const SCHEMA_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

function withholdField(parent: Record<string | number, unknown>, key: string | number, depth: number): unknown {
  let item: unknown;
  try { item = parent[key]; } catch { return WITHHELD_OUTPUT; }
  return withholdDeep(item, depth + 1);
}

/** Bash's output schema (in-process MCP tools take any); another built-in's schema keeps its original (pinned in e2e tests). */
export function withheldFallbackOutput(): { stdout: string; stderr: string; interrupted: boolean } {
  return { stdout: WITHHELD_OUTPUT, stderr: "", interrupted: false };
}

