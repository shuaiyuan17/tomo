import { readFileSync } from "node:fs";
import { resolveClaudeExecutable } from "../../src/agent/claude-login.js";

/**
 * The names the bundled CLI reads from its environment, as far as its binary
 * shows them. The binary keeps most names in one table with nothing between
 * them (`…REMINDER_TURNSCLAUDE_CODE_SKILL…`), and the rest in its messages, so
 * where a name ends is a guess (`nameEndsAt`). A name that only ever appears
 * inside a longer one (`X` in `X_TURNS`), or after `_`, is not read.
 */
let binary: string | undefined;

function cliBinary(): string {
  // latin1: a byte per char, so the offsets are the file's and nothing is mangled.
  binary ??= readFileSync(resolveClaudeExecutable({}), "latin1");
  return binary;
}

/**
 * The first words of the names in the table, where one follows the name
 * before it with nothing between. Any other upper-case word glued on hides
 * where the name ends: `…_TOKENFOO_BAR` and `…_TOKEN_CLAUDE_…` read as one name.
 */
const NEXT_NAME = /^(?:ANTHROPIC|CLAUDE|CCR|SELF|AWS|GOOGLE|AZURE|VERTEX|CLOUD|CLOUDSDK|OTEL|MCP|DPKG|LOCAL|SDK|SLASH|SYSTEM|VOICE|DEBUG|ALLOW|DISABLE|ENABLE|BASH|USE|NODE|NPM|GIT|GH|HTTPS?|NO|SSL|SSH|XDG|CONSOLE|MANUAL)_/;

/**
 * Whether a name can end at `end` in `text`: before anything that is not an
 * upper-case letter, digit or `_` (a lower-case letter too: `…_TOKENsign in`),
 * before an upper-case letter that starts a word in lower case (`…_TOKENArgument`),
 * or before the next name in the table (`…_TOKENNODE_TLS_…`).
 */
function nameEndsAt(text: string, end: number): boolean {
  const next = text.slice(end, end + 16);
  return !/^[A-Z0-9_]/.test(next) || /^[A-Z][a-z]/.test(next) || NEXT_NAME.test(next);
}

export function readsEnvIn(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    // After `_` it is the tail of a longer name (`CLAUDE_CODE_` + `MCP_TOOL_TIMEOUT`).
    if (at > 0 && text[at - 1] === "_") continue;
    if (nameEndsAt(text, at + name.length)) return true;
  }
  return false;
}

export function cliReadsEnv(name: string): boolean {
  return readsEnvIn(cliBinary(), name);
}

/**
 * A name that looks like a credential, an account, an endpoint or a provider:
 * of the CLI's own families (`ANTHROPIC_`, `CLAUDE_`, `CCR_`, `SELF_HOSTED_RUNNER_`,
 * the `_`-led ones), ending in a key, token, secret, passphrase, credential file,
 * auth or refresh hand-off, certificate, URL, socket, proxy, client, session,
 * account, organization, workspace or project id, email, profile, header,
 * file descriptor, gateway, route or host sign-in; or a `CLAUDE_CODE_USE_…` switch.
 */
const CREDENTIAL_NAME = /^(?:_?ANTHROPIC|_?CLAUDE|CCR|SELF_HOSTED_RUNNER)_(?:[A-Z0-9]+_)*?(?:[A-Z0-9]*TOKEN(?:_FILE|_FD|_FILE_DESCRIPTOR|_PATH|_DIR|_FROM_[A-Z]+)?|SESSION_TOKENS|TOKENS_PATH|API_KEY(?:_FD|_FILE_DESCRIPTOR)?|KEY_HELPER|CLIENT_KEY(?:_PASSPHRASE)?|CLIENT_CERT|CA_CERT(?:_B64)?|CERT_STORE|SECRET|CREDENTIAL|CREDS_FILE|PASSPHRASE|AUTHORIZATION_(?:COMMAND|FILE)|AUTH|AUTH_HELPER|AUTHENTICATE|AUTH_ENV_VAR|AUTH_REFRESH|OAUTH_REFRESH|AUTH_SNAPSHOT_PATH|OAUTH_URL|OAUTH_[A-Z]+_BASE|URL|SOCKET|HTTPS?_PROXY|CLIENT_ID|SESSION_ID|SESSION_UUID|ENVIRONMENT_ID|WORK_ID|ACCOUNT_(?:ID|UUID|TAGGED_ID|EMAIL)|LOCK_TO_ACCOUNT|OWNER_(?:ACCT|ORG)|ORG_UUID|ORGANIZATION_(?:ID|UUID)|USER_EMAIL|WORKSPACE_ID|PROJECT_ID|SERVICE_ACCOUNT_ID|FEDERATION_RULE_ID|ENVIRONMENT_KEY|PROFILE|CUSTOM_HEADERS|FILE_DESCRIPTOR|KEY_EXCHANGES|HOSTNAME|ROUTE|ROUTES_TO_[A-Z]+|DIRECT_API|GATEWAY|HOST_AUTH_[A-Z0-9_]+|OAUTH_SCOPES|MANAGED_BY_HOST)$|^CLAUDE_CODE_USE_[A-Z0-9_]+$/;

const FAMILY = /(?:_?ANTHROPIC|_?CLAUDE|CCR|SELF_HOSTED_RUNNER)_/g;

/**
 * The credential-like names (`CREDENTIAL_NAME`) in `text`. A name starts at a
 * family prefix not inside a longer name (a `_`-led one only after something
 * that is not part of a name, as in a message), and runs to where the next
 * one starts or the upper-case run stops. Before a lower-case letter the last
 * capital may start a word (`…_TOKENArgument`) or end the name (`…_URLthis`):
 * the longer reading is kept when it looks like a credential name.
 */
export function credentialEnvNamesIn(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(FAMILY)) {
    const at = match.index;
    const before = at > 0 ? text[at - 1]! : "";
    if (match[0].startsWith("_") ? /[A-Za-z0-9_]/.test(before) : before === "_") continue;
    let stop = at + match[0].length;
    while (stop - at < 64 && /[A-Z0-9_]/.test(text[stop] ?? "") && !(/[A-Z0-9]/.test(text[stop - 1]!) && NEXT_NAME.test(text.slice(stop, stop + 16)))) stop++;
    const whole = text.slice(at, stop);
    const shorter = /[a-z]/.test(text[stop] ?? "") && /[A-Z]/.test(text[stop - 1]!) ? whole.slice(0, -1) : undefined;
    const name = CREDENTIAL_NAME.test(whole) ? whole : shorter !== undefined && CREDENTIAL_NAME.test(shorter) ? shorter : undefined;
    if (name) seen.add(name);
  }
  return [...seen].sort();
}

/**
 * Whether `name` is in `text` other than as the tail of a longer name. What
 * follows it is not looked at, so the answer is the same in every platform's
 * build of the CLI; a name that is only ever the head of a longer one counts.
 */
export function occursIn(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) if (at === 0 || text[at - 1] !== "_") return true;
  return false;
}

/**
 * The credential names `text` shows, against the recorded list. `added`: what
 * the scan finds that is not recorded. `gone`: a recorded name that is not in
 * `text` at all. Each platform's build orders its strings its own way, so the
 * scan can miss a name in one that it cuts out in another (one glued to an
 * unknown word); the list holds them all, and a name the scan misses here is
 * gone only when `occursIn` finds no trace of it either.
 */
export function credentialInventory(text: string, recorded: readonly string[]): { seen: string[]; added: string[]; gone: string[] } {
  const seen = credentialEnvNamesIn(text);
  return {
    seen,
    added: seen.filter((name) => !recorded.includes(name)),
    gone: recorded.filter((name) => !seen.includes(name) && !occursIn(text, name)),
  };
}

/** `credentialInventory` of the bundled CLI's binary. */
export function cliCredentialInventory(recorded: readonly string[]): ReturnType<typeof credentialInventory> {
  return credentialInventory(cliBinary(), recorded);
}
