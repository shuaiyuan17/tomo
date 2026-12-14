/**
 * Signing in to ChatGPT for the OpenCode runtime (`tomo login openai`).
 *
 * The sign-in is OpenCode's own: its `openai` integration runs the OAuth
 * flow, keeps the tokens in `sessions.db` of the state dir and refreshes
 * them. This file starts a host on that same state dir (the daemon's own
 * `loadOpencode` and `hostCreateOptions`, so the database cannot be another
 * one), asks the integration to connect, and waits. A credential is global to
 * the database, not to a directory, so the host the daemon later starts for
 * the workspace finds it.
 *
 * NO TOKEN LEAVES THIS FILE. The host is narrowed to the calls below, none of
 * which returns a credential's value (`credential.list` does, and is not
 * among them). `--status` reads the database itself
 * ({@link readStoredOpenaiSignIns}) and returns a label, never the value. What is printed is the sign-in link and the device code, which
 * are meant for the owner's eyes; every other line that carries text from
 * the host (an error, a failure message) goes through `withoutSecrets`.
 * OpenCode's own log lines are dropped.
 *
 * ONE HOLDER. The refresh token rotates: two hosts on one sign-in would each
 * refresh it and the slower one would be signed out. So the command
 * (cli/login-openai.ts) opens a host here only with Tomo stopped, holding
 * Tomo's maintenance lock and OpenCode's own (`acquireOpencodeLock`,
 * install.ts). `--status` opens no host, so it runs beside a running Tomo.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadNodeSqlite, type SqliteModule } from "../../db/sqlite.js";
import { isEnoent } from "../../fs-utils.js";
import { hostCreateOptions } from "./host.js";
import { loadOpencode } from "./load.js";

export const OPENAI_INTEGRATION = "openai";
/** "Sign in with ChatGPT": a browser on this machine, answered on a loopback port. */
export const CHATGPT_BROWSER_METHOD = "chatgpt-token-sharing";
/** The device-code flow: a link and a code, for a machine with no browser. */
export const CHATGPT_DEVICE_METHOD = "chatgpt-headless";

export interface LoginMethod {
  id?: string;
  type: string;
  label?: string;
}

/** A way the integration is connected. No field of it is a secret. */
export interface LoginConnection {
  type: string;
  id?: string;
  label?: string;
  method?: string;
  status?: { status: string; message?: string };
  experimental?: { identity?: string };
}

export interface LoginAttempt {
  attemptID: string;
  url: string;
  instructions: string;
  time: { created: number; expires: number };
}

export type LoginAttemptStatus = { status: "pending" | "complete" | "expired" } | { status: "failed"; message: string };

/** The slice of the embedded host a sign-in uses. */
export interface LoginHost {
  integration: {
    get(input: { integrationID: string; location: { directory: string } }): Promise<{ data: { id: string; methods: LoginMethod[]; connections: LoginConnection[] } }>;
    oauth: {
      connect(input: { integrationID: string; methodID: string; location: { directory: string } }): Promise<{ data: LoginAttempt }>;
      status(input: { integrationID: string; attemptID: string; location: { directory: string } }): Promise<{ data: LoginAttemptStatus }>;
      cancel(input: { integrationID: string; attemptID: string; location: { directory: string } }): Promise<unknown>;
    };
  };
  /** Asks the provider to revoke an OAuth sign-in, then deletes it. */
  credential: { remove(input: { credentialID: string }): Promise<unknown> };
  close(): Promise<void>;
}

/** The dotted paths of `LoginHost`'s calls: what the contract test looks for on the real host. */
export const LOGIN_HOST_CALLS = [
  "integration.get", "integration.oauth.connect", "integration.oauth.status", "integration.oauth.cancel", "credential.remove", "close",
] as const;

export interface OpenLoginHostOptions {
  /** The installed runtime (`opencodeRuntimeDir`). */
  runtimeDir: string;
  /** `opencodeDataDir`. */
  dataDir: string;
  /** `opencodeStateDir`: where the daemon's host keeps `sessions.db`. */
  stateDir: string;
}

/** A host on the daemon's state dir, narrowed to `LoginHost`, and the directory its calls name. */
export async function openLoginHost(options: OpenLoginHostOptions): Promise<{ host: LoginHost; directory: string }> {
  // A directory of its own to name in the calls: empty, so nothing of the workspace is read for a sign-in.
  const directory = join(options.dataDir, "login");
  for (const dir of [options.stateDir, join(options.stateDir, "config"), directory]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mod = await loadOpencode({ runtimeDir: options.runtimeDir, dataDir: options.dataDir });
  const raw = await mod.OpenCode.create(hostCreateOptions({
    stateDir: options.stateDir,
    workspaceDir: directory,
    // No session runs here, so there is nothing for Tomo's plugin to guard.
    plugin: { id: "tomo-login", setup: () => {} },
    // Dropped, not printed: a log line is the host's own text and is not vetted.
    log: () => {},
    // The catalog is not needed to sign in.
    fetchModels: false,
  }));
  const missing = missingLoginCalls(raw);
  if (missing.length > 0) {
    await (raw as { close?: () => Promise<void> } | null)?.close?.().catch(() => {});
    throw new Error(`The OpenCode host lacks ${missing.join(", ")}: this is not the runtime Tomo was built for`);
  }
  const host = raw as LoginHost;
  return {
    directory,
    host: {
      integration: {
        get: (input) => host.integration.get(input),
        oauth: {
          connect: (input) => host.integration.oauth.connect(input),
          status: (input) => host.integration.oauth.status(input),
          cancel: (input) => host.integration.oauth.cancel(input),
        },
      },
      credential: { remove: (input) => host.credential.remove(input) },
      close: () => host.close(),
    },
  };
}

/** Which of `LOGIN_HOST_CALLS` `host` does not have as a function. */
export function missingLoginCalls(host: unknown): string[] {
  return LOGIN_HOST_CALLS.filter((path) => {
    const value = path.split(".").reduce<unknown>((at, key) => (at !== null && (typeof at === "object" || typeof at === "function") ? (at as Record<string, unknown>)[key] : undefined), host);
    return typeof value !== "function";
  });
}

export interface LoginIo {
  out: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Open the link in a browser, when there is one. Failing is fine: the link is printed either way. */
  openUrl?: (url: string) => void;
  /** Aborted when the owner gives up (Ctrl-C): the attempt is cancelled. */
  signal?: AbortSignal;
}

const INTEGRATION_WAIT_MS = 20_000;
const INTEGRATION_POLL_MS = 100;
const POLL_MS = 1_000;

/**
 * The integration, once it offers the sign-in methods in `need`. The host
 * builds it up in steps after a directory is first named: not there, then
 * with OpenCode's base methods, then with each ChatGPT plugin's own. An
 * answer taken too early would say "not offered", or "not signed in" for a
 * sign-in whose plugin is not loaded yet; so this waits, and `ready` says
 * whether the methods came.
 */
async function openaiIntegration(host: LoginHost, directory: string, need: readonly string[], io: Pick<LoginIo, "sleep" | "now">): Promise<{ methods: LoginMethod[]; connections: LoginConnection[]; ready: boolean }> {
  const deadline = io.now() + INTEGRATION_WAIT_MS;
  for (;;) {
    let found: { methods: LoginMethod[]; connections: LoginConnection[] } | undefined;
    let failure: unknown;
    try {
      const { data } = await host.integration.get({ integrationID: OPENAI_INTEGRATION, location: { directory } });
      // An answer without both lists is not an empty one: it is not an answer.
      if (Array.isArray(data?.methods) && Array.isArray(data.connections)) found = { methods: data.methods, connections: data.connections };
      else failure = new Error("its answer has no list of sign-in methods or of sign-ins");
    } catch (err) {
      failure = err;
    }
    const ready = found !== undefined && need.every((id) => found.methods.some((m) => m?.type === "oauth" && m.id === id));
    if (found && (ready || io.now() >= deadline)) return { ...found, ready };
    if (io.now() >= deadline) throw new Error(`OpenCode has no OpenAI sign-in (${withoutSecrets(messageOf(failure))})`, { cause: failure });
    await io.sleep(INTEGRATION_POLL_MS);
  }
}

/** A stored ChatGPT sign-in, as much of it as may be shown. */
export interface OpenaiSignIn {
  id: string;
  /** The account, when OpenCode knows it (an e-mail address). */
  identity?: string;
  label?: string;
  /** Set when the sign-in is there but no longer works: the provider's words. */
  needsAuth?: string;
}

/** The OAuth sign-ins of the OpenAI integration. An API key someone added is not one, and is not listed. */
export async function openaiSignIns(host: LoginHost, directory: string, io: Pick<LoginIo, "sleep" | "now">): Promise<OpenaiSignIn[]> {
  const { connections, ready } = await openaiIntegration(host, directory, [CHATGPT_BROWSER_METHOD, CHATGPT_DEVICE_METHOD], io);
  // Not "nobody is signed in": the part of OpenCode that knows did not come up.
  if (!ready) throw new Error("OpenCode did not finish loading its ChatGPT sign-in");
  return connections
    .filter((c) => c?.type === "credential" && c.method === "oauth" && typeof c.id === "string")
    .map((c) => ({
      id: c.id as string,
      // The host's own text, so vetted like the rest of it; an e-mail address passes.
      ...(typeof c.experimental?.identity === "string" ? { identity: withoutSecrets(c.experimental.identity) } : {}),
      ...(typeof c.label === "string" ? { label: withoutSecrets(c.label) } : {}),
      ...(c.status?.status === "needs_auth" ? { needsAuth: (typeof c.status.message === "string" && withoutSecrets(c.status.message).trim()) || "it needs signing in again" } : {}),
    }));
}

/** A ChatGPT sign-in as stored, read without a host: its label, and nothing of its value. */
export interface StoredOpenaiSignIn {
  /** The label OpenCode gave it, vetted; undefined when it has none. */
  label?: string;
}

/** `sessions.db` holds something other than what the pinned OpenCode writes, or cannot be read: never "not signed in". */
export class SignInStoreError extends Error {
  constructor(readonly path: string, readonly detail: string) {
    super(`${path}: ${detail}`);
    this.name = "SignInStoreError";
  }
}

/**
 * The ChatGPT sign-ins stored in `<stateDir>/sessions.db`, read straight from
 * the database, READ-ONLY: for `tomo login openai --status`, which runs while
 * Tomo (and its host, on the same database) runs, so it takes no lock and
 * starts no host. Nothing is created: no folder, no database where there is
 * none. The one exception is SQLite's own: it may create the `-shm` beside a WAL
 * database it reads (it needs it to read one); nothing else is written.
 *
 * A row of OpenCode's `credential` table is one when its integration is
 * `openai`, it is the active one (OpenCode keeps replaced credentials,
 * inactive), and its value is an OAuth one. The value holds the tokens: it
 * is parsed here, in memory, only to read its `type`, and no field of it
 * leaves this function, not even in an error (a JSON parser's message quotes
 * the text it failed on, so it is not passed on). No database or no table is
 * "none"; a table without the columns read here, a value that is not what
 * OpenCode writes, or a file that is not a database throws
 * {@link SignInStoreError}.
 */
export function readStoredOpenaiSignIns(stateDir: string, sqlite: SqliteModule = loadNodeSqlite()): StoredOpenaiSignIn[] {
  const path = join(stateDir, "sessions.db");
  try {
    if (!lstatSync(path).isFile()) throw new SignInStoreError(path, "it is not a file");
  } catch (err) {
    if (isEnoent(err)) return [];
    if (err instanceof SignInStoreError) throw err;
    throw new SignInStoreError(path, messageOf(err));
  }
  let db;
  try {
    // A short wait for a writer that holds the database (outside WAL mode); a reader is never in a WAL writer's way.
    db = new sqlite.DatabaseSync(path, { readOnly: true, timeout: 2_000 });
  } catch (err) {
    throw new SignInStoreError(path, messageOf(err));
  }
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get();
    if (table === undefined) return [];
    // Every column OpenCode 2.5.1 writes there is named, so a table of another shape is an error and not an empty answer.
    const rows = db.prepare("SELECT id, integration_id, label, method_id, active, time_updated, value FROM credential WHERE integration_id = ? AND active = 1 ORDER BY time_updated").all(OPENAI_INTEGRATION);
    const signIns: StoredOpenaiSignIn[] = [];
    for (const row of rows) {
      const type = credentialType(row.value);
      // Not skipped: a sign-in that cannot be read is not "not signed in".
      if (type === undefined) throw new SignInStoreError(path, "an active OpenAI credential's value is not in the form OpenCode writes (JSON with a type)");
      if (type !== "oauth") continue;
      const label = typeof row.label === "string" ? withoutSecrets(row.label).trim() : "";
      signIns.push(label ? { label } : {});
    }
    return signIns;
  } catch (err) {
    if (err instanceof SignInStoreError) throw err;
    throw new SignInStoreError(path, withoutSecrets(messageOf(err)));
  } finally {
    db.close();
  }
}

/** The `type` of a stored credential value, or undefined when it is not JSON with a string `type`. Nothing else is looked at. */
function credentialType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  const type = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { type?: unknown }).type : undefined;
  return typeof type === "string" ? type : undefined;
}

export type OpenaiLoginResult =
  | { outcome: "complete"; signIns: OpenaiSignIn[] }
  | { outcome: "failed"; message: string }
  | { outcome: "expired" }
  | { outcome: "cancelled" };

/**
 * Run one sign-in: start the flow, print the link (and the code, for the
 * device flow), and wait until the host says how it ended. The attempt is
 * cancelled when the owner gives up, and when it outlives its own deadline.
 */
export async function runOpenaiLogin(host: LoginHost, directory: string, options: { device: boolean }, io: LoginIo): Promise<OpenaiLoginResult> {
  const methodID = options.device ? CHATGPT_DEVICE_METHOD : CHATGPT_BROWSER_METHOD;
  const { methods, ready } = await openaiIntegration(host, directory, [methodID], io);
  if (!ready) {
    const offered = methods.filter((m) => m?.type === "oauth" && typeof m.id === "string").map((m) => m.id).join(", ");
    return { outcome: "failed", message: `this OpenCode does not offer the ${methodID} sign-in (it offers: ${withoutSecrets(offered) || "none"})` };
  }

  const where = { integrationID: OPENAI_INTEGRATION, location: { directory } };
  const { data: attempt } = await host.integration.oauth.connect({ ...where, methodID });
  const link = signInLink(attempt?.url, options.device ? "device" : "browser");
  if (typeof attempt?.attemptID !== "string") return { outcome: "failed", message: "OpenCode started the sign-in without a link to open" };
  const cancel = () => host.integration.oauth.cancel({ ...where, attemptID: attempt.attemptID }).then(() => {}, () => {});
  if (link === null) {
    // Started, but with a link that is not shown: it is not left waiting.
    await cancel();
    return { outcome: "failed", message: "OpenCode started the sign-in without a link Tomo can show (it is not the auth.openai.com sign-in link of this flow)" };
  }

  if (options.device) {
    io.out("Open this link on any device and enter the code:");
    io.out(`  ${link}`);
    io.out(`  ${deviceCode(attempt.instructions)}`);
  } else {
    io.out("Open this link in a browser on this machine to sign in to ChatGPT:");
    io.out(`  ${link}`);
    try { io.openUrl?.(link); } catch { /* the link is printed */ }
  }
  io.out("Waiting for the sign-in to finish (Ctrl-C to give up) ...");

  const expires = typeof attempt.time?.expires === "number" ? attempt.time.expires : io.now() + 10 * 60_000;
  for (;;) {
    if (io.signal?.aborted) {
      await cancel();
      return { outcome: "cancelled" };
    }
    let status: LoginAttemptStatus;
    try {
      status = (await host.integration.oauth.status({ ...where, attemptID: attempt.attemptID })).data;
    } catch (err) {
      // The host forgets an attempt once it is over: without an answer it did not complete.
      await cancel();
      return { outcome: "failed", message: withoutSecrets(messageOf(err)) };
    }
    if (status?.status === "complete") return { outcome: "complete", signIns: await openaiSignIns(host, directory, io) };
    if (status?.status === "failed") return { outcome: "failed", message: withoutSecrets(typeof status.message === "string" ? status.message : "the sign-in failed") };
    if (status?.status === "expired") return { outcome: "expired" };
    if (status?.status !== "pending") {
      await cancel();
      return { outcome: "failed", message: "OpenCode gave a sign-in state Tomo does not know" };
    }
    if (io.now() > expires) {
      await cancel();
      return { outcome: "expired" };
    }
    await io.sleep(POLL_MS);
  }
}

/** Sign out: every ChatGPT sign-in is revoked at the provider (as far as it answers) and deleted. How many there were. */
export async function openaiLogout(host: LoginHost, directory: string, io: Pick<LoginIo, "sleep" | "now">): Promise<number> {
  const signIns = await openaiSignIns(host, directory, io);
  for (const signIn of signIns) await host.credential.remove({ credentialID: signIn.id });
  return signIns.length;
}

/** The code of a device flow, out of the host's "Enter code: XXXX-XXXXX". Nothing else of the sentence is printed. */
function deviceCode(instructions: unknown): string {
  const code = typeof instructions === "string" ? /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(instructions)?.[0] : undefined;
  return code ? `Code: ${code}` : "The code is shown on that page's sign-in request (OpenCode did not give one)";
}

/** Where OpenAI's sign-in pages are. The pinned package's two ChatGPT flows both start there. */
const SIGN_IN_HOST = "auth.openai.com";
/**
 * The query fields of the links the pinned package builds (an OAuth
 * authorization request with PKCE; the device link has none). None of them is
 * a credential. A field outside this list is not shown: a new one arrives
 * with a new pin, and the contract test, which runs the real flow through
 * this, fails until it is looked at.
 */
const SIGN_IN_FIELDS = new Set([
  "client_id", "agent_name_hint", "ext_agent_host_id", "response_type", "redirect_uri", "scope", "resource",
  "state", "nonce", "code_challenge", "code_challenge_method",
]);

/** The page each flow of the pinned package starts on. */
const SIGN_IN_PATHS = { browser: "/api/accounts/authorize", device: "/codex/device" } as const;

/** Whether `raw` is an http address on this machine: where the browser flow's answer must come back to. */
function isLoopback(raw: string | null): boolean {
  if (raw === null) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/**
 * The link to show, or null. The link is the one host text that cannot be put
 * through {@link withoutSecrets} (it would not open), so it is printed only
 * when it is this flow's sign-in link: https, OpenAI's sign-in host, the
 * flow's own page, no user or password in front, no fragment, only the fields
 * above; for the browser flow an answer that comes back to this machine, and
 * for the device flow no fields at all.
 */
export function signInLink(raw: unknown, flow: "browser" | "device"): string | null {
  if (typeof raw !== "string" || raw.length > 4000 || /\s/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== SIGN_IN_HOST || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") return null;
  if (url.pathname !== SIGN_IN_PATHS[flow]) return null;
  const names = [...url.searchParams.keys()];
  // Each field once: with two `redirect_uri`, which one the sign-in site honours is not ours to guess.
  if (names.some((name) => !SIGN_IN_FIELDS.has(name)) || new Set(names).size !== names.length) return null;
  if (flow === "device" ? names.length > 0 : !isLoopback(url.searchParams.get("redirect_uri"))) return null;
  return url.href;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `text` with anything shaped like a credential cut out: a JWT, an `sk-` key,
 * a bearer value, the whole value of a field named like a secret (quoted, or
 * up to the next separator or line end), a prefixed id or token (`rt_…`), and any
 * unbroken run of 32 or more token characters. Meant for the host's own words
 * (an error, a failure message, a label); the sign-in link goes through
 * {@link signInLink} instead, or it could not be opened.
 *
 * It is the second line, not the first: the first is that this module never
 * asks the host for a credential's value (`LoginHost` has no call that
 * returns one). A short secret with no name and no shape, in a sentence the
 * host wrote, is beyond what a pattern can know.
 */
export function withoutSecrets(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(bearer)\s+\S+/gi, "$1 [redacted]")
    .replace(/([A-Za-z0-9_-]*(?:refresh|access|token|secret|passw|authorization|credential|api[_-]?key|code)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\[^])*"?|'(?:[^'\\]|\\[^])*'?|[^&,;}\n]+)/gi, "$1[redacted]")
    .replace(/\b[a-z]{2,5}_[A-Za-z0-9._-]{20,}/g, "[redacted]")
    .replace(/[A-Za-z0-9_\-+=~]{32,}/g, "[redacted]")
    .slice(0, 500);
}
