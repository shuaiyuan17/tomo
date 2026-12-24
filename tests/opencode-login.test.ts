import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadNodeSqlite } from "../src/db/sqlite.js";
import { runLoginOpenai, type LoginOpenaiDeps } from "../src/cli/login-openai.js";
import { runLogin } from "../src/cli/login.js";
import {
  openaiLogout, openaiSignIns, readStoredOpenaiSignIns, runOpenaiLogin, signInLink, withoutSecrets, SignInStoreError,
  type LoginHost, type LoginIo, type OpenaiLoginResult,
} from "../src/runtime/opencode/index.js";
import { CHATGPT_BROWSER_METHOD, CHATGPT_DEVICE_METHOD, type LoginAttemptStatus, type LoginConnection, type LoginMethod } from "../src/runtime/opencode/login.js";
import { OPENCODE_SDK_VERSION, type OpencodeRuntimeStatus } from "../src/runtime/opencode/install.js";

// Strings shaped like what a sign-in holds. None is real; each must never be printed.
const JWT = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
const REFRESH = "rt_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6.Q7r8S9t0";
const API_KEY = "sk-proj-abcdefghijklmnopqrstuvwx";
const OPAQUE = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6";
const SECRETS = [JWT, REFRESH, API_KEY, OPAQUE];
const LEAKY = `request failed: {"refresh":"${REFRESH}","access":"${JWT}"} Authorization: Bearer ${OPAQUE} key ${API_KEY}`;

const AUTH_BASE = "https://auth.openai.com/api/accounts/authorize";
const LOOPBACK = "redirect_uri=http%3A%2F%2F127.0.0.1%3A54003%2Fauth%2Fcallback";
const AUTH_URL = `${AUTH_BASE}?client_id=dynamic_agent_client&${LOOPBACK}&state=st4te&code_challenge=chall3nge`;
const DEVICE_URL = "https://auth.openai.com/codex/device";
const METHODS: LoginMethod[] = [
  { type: "key" }, { type: "env" },
  { id: CHATGPT_BROWSER_METHOD, type: "oauth", label: "Sign in with ChatGPT" },
  { id: CHATGPT_DEVICE_METHOD, type: "oauth", label: "Codex device code (legacy)" },
];
const SIGNED_IN: LoginConnection = { type: "credential", id: "cred_1", label: "ChatGPT", method: "oauth", experimental: { identity: "sam@example.com" } };

interface FakeOptions {
  methods?: LoginMethod[];
  connections?: LoginConnection[];
  /** One per status call; the last repeats. An Error is thrown. */
  statuses?: Array<LoginAttemptStatus | Error>;
  /** How many `integration.get` calls fail before the integration is there (plugins load late). */
  lateBy?: number;
  attempt?: Partial<{ attemptID: unknown; url: unknown; instructions: unknown; time: { created: number; expires: number } }>;
  /** What the connections are once a status said `complete`. */
  afterComplete?: LoginConnection[];
}

function fakeHost(options: FakeOptions = {}) {
  const calls: string[] = [];
  let connections = options.connections ?? [];
  let gets = 0;
  let polls = 0;
  const statuses = options.statuses ?? [{ status: "pending" }, { status: "complete" }];
  const host: LoginHost = {
    integration: {
      get: async (input) => {
        calls.push(`get ${input.integrationID}`);
        const late = (options.lateBy ?? 0) - gets++;
        if (late > 1) throw new Error(`Integration not found: ${input.integrationID}`);
        // As the real host does: OpenCode's own methods first, the ChatGPT plugins' after.
        if (late === 1) return { data: { id: "openai", methods: [{ type: "key" }, { type: "env" }], connections } };
        return { data: { id: "openai", methods: options.methods ?? METHODS, connections } };
      },
      oauth: {
        connect: async (input) => {
          calls.push(`connect ${input.methodID}`);
          const device = input.methodID === CHATGPT_DEVICE_METHOD;
          return { data: {
            attemptID: "con_1", url: device ? DEVICE_URL : AUTH_URL,
            instructions: device ? "Enter code: ABCD-EFGHI" : "Complete authorization in your browser. This window will close automatically.",
            time: { created: 1_000, expires: 601_000 }, ...options.attempt,
          } as never };
        },
        status: async () => {
          calls.push("status");
          const next = statuses[Math.min(polls++, statuses.length - 1)];
          if (next instanceof Error) throw next;
          if (next.status === "complete") connections = options.afterComplete ?? [SIGNED_IN];
          return { data: next };
        },
        cancel: async () => { calls.push("cancel"); },
      },
    },
    credential: { remove: async (input) => { calls.push(`remove ${input.credentialID}`); connections = connections.filter((c) => c.id !== input.credentialID); } },
    close: async () => { calls.push("close"); },
  };
  return { host, calls };
}

function fakeIo(o: { abortAfterSleeps?: number; msPerSleep?: number } = {}) {
  const out: string[] = [];
  const opened: string[] = [];
  const abort = new AbortController();
  let now = 1_000;
  let sleeps = 0;
  const io: LoginIo = {
    out: (line) => out.push(line),
    sleep: async (ms) => { now += o.msPerSleep ?? ms; if (++sleeps === o.abortAfterSleeps) abort.abort(); },
    now: () => now,
    openUrl: (url) => opened.push(url),
    signal: abort.signal,
  };
  return { io, out, opened };
}

describe("runOpenaiLogin", () => {
  it("starts the browser sign-in, prints and opens the link, and waits until the host says it is complete", async () => {
    const { host, calls } = fakeHost();
    const { io, out, opened } = fakeIo();
    const result = await runOpenaiLogin(host, "/login", { device: false }, io);
    expect(result).toEqual({ outcome: "complete", signIns: [{ id: "cred_1", identity: "sam@example.com", label: "ChatGPT" }] });
    expect(out).toEqual([
      "Open this link in a browser on this machine to sign in to ChatGPT:",
      `  ${AUTH_URL}`,
      "Waiting for the sign-in to finish (Ctrl-C to give up) ...",
    ]);
    expect(opened).toEqual([AUTH_URL]);
    expect(calls).toEqual(["get openai", `connect ${CHATGPT_BROWSER_METHOD}`, "status", "status", "get openai"]);
  });

  it("with --device uses the device-code method, prints the link and the code, and opens no browser", async () => {
    const { host, calls } = fakeHost();
    const { io, out, opened } = fakeIo();
    expect((await runOpenaiLogin(host, "/login", { device: true }, io)).outcome).toBe("complete");
    expect(out).toEqual([
      "Open this link on any device and enter the code:",
      `  ${DEVICE_URL}`,
      "  Code: ABCD-EFGHI",
      "Waiting for the sign-in to finish (Ctrl-C to give up) ...",
    ]);
    expect(opened).toEqual([]);
    expect(calls).toContain(`connect ${CHATGPT_DEVICE_METHOD}`);
  });

  it("prints nothing of the device instructions but the code", async () => {
    const { host } = fakeHost({ attempt: { instructions: `Enter code: WXYZ-12345 then paste ${REFRESH}` } });
    const { io, out } = fakeIo();
    await runOpenaiLogin(host, "/login", { device: true }, io);
    expect(out[2]).toBe("  Code: WXYZ-12345");
    const none = fakeHost({ attempt: { instructions: LEAKY } });
    const second = fakeIo();
    await runOpenaiLogin(none.host, "/login", { device: true }, second.io);
    expect(second.out[2]).toMatch(/OpenCode did not give one/);
  });

  it("waits for the integration when the host's plugins are not set up yet, and gives up when it never comes", async () => {
    const late = fakeHost({ lateBy: 3 });
    expect((await runOpenaiLogin(late.host, "/login", { device: false }, fakeIo().io)).outcome).toBe("complete");
    const never = fakeHost({ lateBy: Number.POSITIVE_INFINITY });
    await expect(runOpenaiLogin(never.host, "/login", { device: false }, fakeIo().io)).rejects.toThrow(/OpenCode has no OpenAI sign-in/);
    expect(never.calls).not.toContain(`connect ${CHATGPT_BROWSER_METHOD}`);
  });

  it("does not read an answer without its lists as an empty store", async () => {
    for (const data of [{ id: "openai", methods: METHODS }, { id: "openai", methods: METHODS, connections: "none" }, { id: "openai", connections: [] }, undefined]) {
      const broken = fakeHost();
      broken.host.integration.get = async () => ({ data }) as never;
      await expect(openaiSignIns(broken.host, "/login", fakeIo().io)).rejects.toThrow(/OpenCode has no OpenAI sign-in \(its answer has no list/);
      await expect(openaiLogout(broken.host, "/login", fakeIo().io)).rejects.toThrow(/OpenCode has no OpenAI sign-in/);
      const s = fakeIo();
      await expect(runOpenaiLogin(broken.host, "/login", { device: false }, s.io)).rejects.toThrow(/OpenCode has no OpenAI sign-in/);
      expect(s.out).toEqual([]);
      expect(broken.calls.some((c) => c.startsWith("connect") || c.startsWith("remove"))).toBe(false);
    }
  });

  it("does not read a store as empty while the ChatGPT sign-in is still loading: it waits, and refuses if it never loads", async () => {
    // Signed in, but for the first asks the host shows OpenCode's base methods only.
    const late = fakeHost({ lateBy: 4, connections: [] });
    late.host.integration.get = ((get) => async (input) => {
      const answer = await get(input);
      const loaded = answer.data.methods.length > 2;
      return { data: { ...answer.data, connections: loaded ? [SIGNED_IN] : [] } };
    })(late.host.integration.get);
    expect((await openaiSignIns(late.host, "/login", fakeIo().io)).map((s) => s.id)).toEqual(["cred_1"]);

    const half = fakeHost({ methods: [{ type: "key" }, { id: CHATGPT_BROWSER_METHOD, type: "oauth" }] });
    await expect(openaiSignIns(half.host, "/login", fakeIo().io)).rejects.toThrow(/did not finish loading/);
    await expect(openaiLogout(half.host, "/login", fakeIo().io)).rejects.toThrow(/did not finish loading/);
    expect(half.calls.some((c) => c.startsWith("remove"))).toBe(false);
  });

  it("does not start a flow the host does not offer", async () => {
    const { host, calls } = fakeHost({ methods: [{ type: "key" }, { id: "chatgpt-browser", type: "oauth" }] });
    const { io, out } = fakeIo();
    expect(await runOpenaiLogin(host, "/login", { device: false }, io)).toEqual({
      outcome: "failed", message: `this OpenCode does not offer the ${CHATGPT_BROWSER_METHOD} sign-in (it offers: chatgpt-browser)`,
    });
    expect(new Set(calls)).toEqual(new Set(["get openai"]));
    expect(out).toEqual([]);
  });

  it.each([
    ["no link", { url: undefined }],
    ["a link that is not https", { url: AUTH_URL.replace("https:", "http:") }],
    ["a link that is something else entirely", { url: `javascript:alert("${JWT}")` }],
    ["a link to some other site", { url: AUTH_URL.replace("auth.openai.com", "auth.openai.com.example.net") }],
    ["a link with a token in a field", { url: `${AUTH_URL}&access_token=${JWT}` }],
    ["a link with a secret in a field", { url: `${AUTH_URL}&client_secret=${OPAQUE}` }],
    ["a link with a code to redeem", { url: `${AUTH_URL}&code=${OPAQUE}` }],
    ["a link with a password in front", { url: AUTH_URL.replace("https://", `https://user:${OPAQUE}@`) }],
    ["a link with a field named for a credential", { url: `${AUTH_URL}&refresh=short-secret` }],
    ["a link with a field the pinned package does not send", { url: `${AUTH_URL}&hint=short-secret` }],
    ["a link to another port", { url: AUTH_URL.replace("auth.openai.com", "auth.openai.com:8443") }],
    ["a link with a fragment", { url: `${AUTH_URL}#access_token=${JWT}` }],
    ["a link with two answers' addresses, the first on this machine", { url: `${AUTH_URL}&redirect_uri=${encodeURIComponent("https://example.net/callback")}` }],
    ["a link with a field given twice", { url: `${AUTH_URL}&state=other` }],
    ["a link to another page of the sign-in site", { url: AUTH_URL.replace("/api/accounts/authorize", "/api/accounts/other") }],
    ["a link whose answer goes to no address", { url: `${AUTH_BASE}?client_id=x&state=s` }],
    ["a link whose answer goes to another machine", { url: `${AUTH_BASE}?client_id=x&redirect_uri=${encodeURIComponent("http://203.0.113.7:54003/auth/callback")}` }],
    ["a link whose answer goes to an https site", { url: `${AUTH_BASE}?client_id=x&redirect_uri=${encodeURIComponent("https://127.0.0.1.example.net/auth/callback")}` }],
    ["no attempt id", { attemptID: undefined }],
  ])("fails without printing or opening anything when the host gives %s", async (_name, attempt) => {
    for (const device of [false, true]) {
      const { host, calls } = fakeHost({ attempt });
      const { io, out, opened } = fakeIo();
      const result = await runOpenaiLogin(host, "/login", { device }, io) as Extract<OpenaiLoginResult, { outcome: "failed" }>;
      expect(result.outcome).toBe("failed");
      for (const secret of SECRETS) expect(result.message).not.toContain(secret);
      expect(out).toEqual([]);
      expect(opened).toEqual([]);
      // An attempt the host did start is not left waiting.
      expect(calls.some((c) => c.startsWith("status"))).toBe(false);
      if (!("attemptID" in attempt)) expect(calls.some((c) => c.startsWith("cancel"))).toBe(true);
    }
  });

  it("shows the links the pinned package gives, as they are", () => {
    expect(signInLink(AUTH_URL, "browser")).toBe(AUTH_URL);
    expect(signInLink(DEVICE_URL, "device")).toBe(DEVICE_URL);
    // Each flow has its own page: one flow's link is not shown for the other, and the device link carries nothing.
    expect(signInLink(AUTH_URL, "device")).toBeNull();
    expect(signInLink(DEVICE_URL, "browser")).toBeNull();
    expect(signInLink(`${DEVICE_URL}?state=x`, "device")).toBeNull();
    expect(signInLink(AUTH_URL.replace("127.0.0.1", "localhost"), "browser")).not.toBeNull();
    const real = "https://auth.openai.com/api/accounts/authorize?client_id=x&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A54003%2Fauth%2Fcallback&scope=openid+chatgpt.tokens.use.direct&state=s&nonce=n&code_challenge_method=S256&code_challenge=c";
    expect(signInLink(real, "browser")).toBe(real);
  });

  it("reports a failed sign-in in the host's words, with anything token-shaped cut out", async () => {
    const { host } = fakeHost({ statuses: [{ status: "pending" }, { status: "failed", message: `ChatGPT sign-in finished without token sharing. ${LEAKY}` }] });
    const result = await runOpenaiLogin(host, "/login", { device: false }, fakeIo().io) as Extract<OpenaiLoginResult, { outcome: "failed" }>;
    expect(result.outcome).toBe("failed");
    expect(result.message).toContain("ChatGPT sign-in finished without token sharing.");
    for (const secret of SECRETS) expect(result.message).not.toContain(secret);
  });

  it("reports an attempt the host calls expired", async () => {
    const { host, calls } = fakeHost({ statuses: [{ status: "pending" }, { status: "expired" }] });
    expect(await runOpenaiLogin(host, "/login", { device: false }, fakeIo().io)).toEqual({ outcome: "expired" });
    expect(calls).not.toContain("cancel");
  });

  it("cancels an attempt that is still pending past its own deadline, and calls it expired", async () => {
    const { host, calls } = fakeHost({ statuses: [{ status: "pending" }] });
    // Ten minutes of attempt, a minute per poll.
    expect(await runOpenaiLogin(host, "/login", { device: false }, fakeIo({ msPerSleep: 60_000 }).io)).toEqual({ outcome: "expired" });
    expect(calls.filter((c) => c === "status").length).toBe(12);
    expect(calls.at(-1)).toBe("cancel");
  });

  it("cancels the attempt when the owner gives up", async () => {
    const { host, calls } = fakeHost({ statuses: [{ status: "pending" }] });
    expect(await runOpenaiLogin(host, "/login", { device: false }, fakeIo({ abortAfterSleeps: 2 }).io)).toEqual({ outcome: "cancelled" });
    expect(calls.at(-1)).toBe("cancel");
  });

  it.each([
    ["the host no longer knows the attempt", new Error(`OAuth attempt not found: con_1 ${LEAKY}`)],
    ["the host gives a state Tomo does not know", { status: "authorized" } as never],
  ])("does not call it signed in when %s", async (_name, status) => {
    const { host, calls } = fakeHost({ statuses: [{ status: "pending" }, status] });
    const result = await runOpenaiLogin(host, "/login", { device: false }, fakeIo().io) as Extract<OpenaiLoginResult, { outcome: "failed" }>;
    expect(result.outcome).toBe("failed");
    for (const secret of SECRETS) expect(result.message).not.toContain(secret);
    expect(calls.at(-1)).toBe("cancel");
  });
});

describe("the stored sign-in", () => {
  const connections: LoginConnection[] = [
    SIGNED_IN,
    { type: "credential", id: "cred_key", label: "an API key", method: "key" },
    { type: "env", id: "OPENAI_API_KEY" } as LoginConnection,
    { type: "credential", id: "cred_2", label: `old ${REFRESH}`, method: "oauth", status: { status: "needs_auth", message: `invalid_grant ${LEAKY}` } },
  ];

  it("lists the ChatGPT sign-ins only, with the host's text vetted", async () => {
    const { host } = fakeHost({ connections });
    const signIns = await openaiSignIns(host, "/login", fakeIo().io);
    expect(signIns.map((s) => s.id)).toEqual(["cred_1", "cred_2"]);
    expect(signIns[0]).toEqual({ id: "cred_1", identity: "sam@example.com", label: "ChatGPT" });
    expect(signIns[1].needsAuth).toContain("invalid_grant");
    for (const secret of SECRETS) expect(JSON.stringify(signIns)).not.toContain(secret);
  });

  it("signs out of ChatGPT and leaves an API key alone", async () => {
    const { host, calls } = fakeHost({ connections });
    expect(await openaiLogout(host, "/login", fakeIo().io)).toBe(2);
    expect(calls.filter((c) => c.startsWith("remove"))).toEqual(["remove cred_1", "remove cred_2"]);
    const empty = fakeHost();
    expect(await openaiLogout(empty.host, "/login", fakeIo().io)).toBe(0);
    expect(empty.calls).toEqual(["get openai"]);
  });
});

describe("withoutSecrets", () => {
  it("cuts out what is shaped like a credential and keeps the words around it", () => {
    for (const secret of SECRETS) {
      for (const text of [secret, `error: ${secret}.`, `{"refresh":"${secret}"}`, `access_token=${secret}&x=1`, `Bearer ${secret}`]) {
        expect(withoutSecrets(text), text).not.toContain(secret);
      }
    }
    // The whole value of a field named like a secret goes, short and with spaces too.
    for (const text of ['{"refresh_token":"short secret"}', "{'access': 'short secret'}", "refresh_token=short secret", 'failed: {"id_token" : "short secret", "x": 1}', "client_secret: short secret", 'apiKey="short secret"']) {
      expect(withoutSecrets(text), text).not.toMatch(/short|secret"|secret'|secret$/);
    }
    expect(withoutSecrets('{"x": 1, "refresh_token":"short secret", "y": 2}')).toContain('"y": 2');
    // Each of these is caught by one rule only (too short for the long-run rule, no field name): a JWT, an `sk-` key.
    const shortJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln";
    expect(withoutSecrets(`rejected ${shortJwt} by server`)).toBe("rejected [redacted] by server");
    expect(withoutSecrets("eyJhbGciOiJIUzI1NiJ9 alone")).toBe("[redacted] alone");
    expect(withoutSecrets("key sk-abc12345XYZ was refused")).toBe("key [redacted] was refused");
    expect(withoutSecrets("ask-me later, task-12345678")).toBe("ask-me later, task-12345678");
    // A quote inside the value does not end it.
    for (const text of ['{"access_token":"begin\\"sensitive"}', "{'refresh':'begin\\'sensitive'}", '{"token":"begin\\\\\\"sensitive and more"}']) {
      expect(withoutSecrets(text), text).not.toMatch(/begin|sensitive|more/);
    }
    expect(withoutSecrets("ChatGPT sign-in did not return a client ID. Connect again.")).toBe("ChatGPT sign-in did not return a client ID. Connect again.");
    expect(withoutSecrets("sam@example.com")).toBe("sam@example.com");
    expect(withoutSecrets("ENOENT: no such file or directory, open '/Users/sam/.tomo/data/opencode/state/sessions.db'")).toContain("/data/opencode/state/sessions.db");
    expect(withoutSecrets("x".repeat(40) + " " + "word ".repeat(400)).length).toBeLessThanOrEqual(500);
  });
});

describe("readStoredOpenaiSignIns (what --status reads, read-only)", () => {
  const { DatabaseSync } = loadNodeSqlite();
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-opencode-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = () => join(dir, "sessions.db");
  const OAUTH = JSON.stringify({ type: "oauth", methodID: CHATGPT_BROWSER_METHOD, refresh: REFRESH, access: JWT, expires: 1_900_000_000_000, metadata: { accountId: OPAQUE } });
  const KEY = JSON.stringify({ type: "key", key: API_KEY });

  function store(rows: Array<{ id: string; integration: string | null; label: string | null; value: string; active?: number }>, ddl = "CREATE TABLE credential (time_created integer NOT NULL, time_updated integer NOT NULL, id text PRIMARY KEY, integration_id text, label text, method_id text, active integer, value text NOT NULL)") {
    const db = new DatabaseSync(dbPath());
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(ddl);
    let t = 0;
    for (const row of rows) db.prepare("INSERT INTO credential (time_created, time_updated, id, integration_id, label, method_id, active, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(++t, t, row.id, row.integration, row.label, "m", row.active ?? 1, row.value);
    return db;
  }

  it("is none, and makes nothing, when there is no database or no table", () => {
    expect(readStoredOpenaiSignIns(join(dir, "absent"))).toEqual([]);
    expect(existsSync(join(dir, "absent"))).toBe(false);
    new DatabaseSync(dbPath()).close();
    expect(readStoredOpenaiSignIns(dir)).toEqual([]);
  });

  it("lists the OpenAI OAuth sign-ins only, by label, and returns nothing of their value", () => {
    store([
      { id: "cred_1", integration: "openai", label: "ChatGPT", value: OAUTH },
      { id: "cred_2", integration: "openai", label: "a key", value: KEY },
      { id: "cred_3", integration: "anthropic", label: "elsewhere", value: OAUTH },
      { id: "cred_4", integration: "openai", label: "not JSON, and inactive", value: `{${REFRESH}`, active: 0 },
      { id: "cred_5", integration: "openai", label: null, value: OAUTH },
      { id: "cred_6", integration: "openai", label: "external", value: JSON.stringify({ type: "external", methodID: "x" }) },
    ]).close();
    const signIns = readStoredOpenaiSignIns(dir);
    expect(signIns).toEqual([{ label: "ChatGPT" }, {}]);
    for (const secret of SECRETS) expect(JSON.stringify(signIns)).not.toContain(secret);
  });

  it("reads beside a writer that holds the database open, in a transaction, and leaves the database file as it was", () => {
    const writer = store([{ id: "cred_1", integration: "openai", label: "ChatGPT", value: OAUTH }]);
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare("UPDATE credential SET label = 'uncommitted'").run();
      expect(readStoredOpenaiSignIns(dir)).toEqual([{ label: "ChatGPT" }]);
      writer.exec("ROLLBACK");
    } finally {
      writer.close();
    }
    const before = readFileSync(dbPath());
    expect(readStoredOpenaiSignIns(dir)).toEqual([{ label: "ChatGPT" }]);
    expect(readFileSync(dbPath()).equals(before)).toBe(true);
  });

  it("counts only the active credential: an older OAuth one kept inactive beside an active key is not a sign-in", () => {
    store([
      { id: "cred_old", integration: "openai", label: "ChatGPT", value: OAUTH, active: 0 },
      { id: "cred_key", integration: "openai", label: "a key", value: KEY, active: 1 },
    ]).close();
    expect(readStoredOpenaiSignIns(dir)).toEqual([]);
  });

  it("refuses, naming the file and never quoting it, an active OpenAI value that is not JSON with a string type", () => {
    for (const value of [`{"refresh":"${REFRESH}"`, JSON.stringify({ refresh: REFRESH, access: JWT }), JSON.stringify({ type: 7, refresh: REFRESH }), JSON.stringify([REFRESH]), `rt ${OPAQUE}`]) {
      rmSync(dbPath(), { force: true });
      rmSync(`${dbPath()}-wal`, { force: true });
      rmSync(`${dbPath()}-shm`, { force: true });
      store([{ id: "cred_1", integration: "openai", label: "ChatGPT", value }]).close();
      let message = "";
      try {
        readStoredOpenaiSignIns(dir);
      } catch (err) {
        expect(err).toBeInstanceOf(SignInStoreError);
        message = (err as Error).message;
      }
      expect(message).toBe(`${dbPath()}: an active OpenAI credential's value is not in the form OpenCode writes (JSON with a type)`);
      for (const secret of SECRETS) expect(message).not.toContain(secret);
    }
  });

  it("opens the database read-only: the database and its -wal stay byte for byte; SQLite may create the -shm beside them, the only change allowed", () => {
    // A database a running host is writing: its last changes are still in the -wal, not in the file.
    const writer = new DatabaseSync(join(dir, "live.db"));
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE credential (time_created integer NOT NULL, time_updated integer NOT NULL, id text PRIMARY KEY, integration_id text, label text, method_id text, active integer, value text NOT NULL)");
    writer.prepare("INSERT INTO credential VALUES (1, 1, 'cred_1', 'openai', 'ChatGPT', 'm', 1, ?)").run(OAUTH);
    // Its files as they are at this moment, as another process would find them.
    const snapshot = join(dir, "snapshot");
    mkdirSync(snapshot);
    for (const suffix of ["", "-wal"]) writeFileSync(join(snapshot, `sessions.db${suffix}`), readFileSync(join(dir, `live.db${suffix}`)));
    writer.close();
    const before = { db: readFileSync(join(snapshot, "sessions.db")), wal: readFileSync(join(snapshot, "sessions.db-wal")) };
    expect(before.wal.length).toBeGreaterThan(0);

    expect(readStoredOpenaiSignIns(snapshot)).toEqual([{ label: "ChatGPT" }]);
    // A read-write connection, the last one to close, would have checkpointed the -wal into the file and deleted it.
    expect(readFileSync(join(snapshot, "sessions.db")).equals(before.db)).toBe(true);
    expect(readFileSync(join(snapshot, "sessions.db-wal")).equals(before.wal)).toBe(true);
    // The one file a read may add: SQLite's shared-memory index (-shm), which it needs to read a WAL database. Nothing else.
    expect(readdirSync(snapshot).filter((name) => name !== "sessions.db-shm").sort()).toEqual(["sessions.db", "sessions.db-wal"]);
  });

  it("refuses, naming the file, a table of another shape or a file that is not a database: never \"not signed in\"", () => {
    store([], "CREATE TABLE credential (time_created integer, time_updated integer, id text, integration_id text, label text, method_id text, active integer, secret text)").close();
    expect(() => readStoredOpenaiSignIns(dir)).toThrow(SignInStoreError);
    expect(() => readStoredOpenaiSignIns(dir)).toThrow(`${dbPath()}: no such column: value`);
    rmSync(dbPath());
    writeFileSync(dbPath(), "this is not a database, it is long enough to have a header page of some kind ".repeat(20));
    expect(() => readStoredOpenaiSignIns(dir)).toThrow(SignInStoreError);
    rmSync(dbPath());
    mkdirSync(dbPath());
    expect(() => readStoredOpenaiSignIns(dir)).toThrow(`${dbPath()}: it is not a file`);
  });

  it("through the command: a sign-in is shown by its label, and no field of its value is printed", async () => {
    store([{ id: "cred_1", integration: "openai", label: "ChatGPT", value: OAUTH }, { id: "cred_2", integration: "openai", label: "a key", value: KEY }]).close();
    const out: string[] = [];
    const err: string[] = [];
    const deps = {
      mode: "status", device: false,
      runtimeStatus: () => ({ state: "installed", dir: "/r", pinned: OPENCODE_SDK_VERSION, version: OPENCODE_SDK_VERSION }),
      storedSignIns: () => readStoredOpenaiSignIns(dir),
      scrub: withoutSecrets,
      io: { ...fakeIo().io, out: (line: string) => out.push(line) },
      err: (line: string) => err.push(line),
    } as unknown as LoginOpenaiDeps;
    expect(await runLoginOpenai(deps)).toBe(0);
    expect(out[0]).toBe("Signed in to ChatGPT (ChatGPT).");
    expect(out).toHaveLength(2);
    const printed = [...out, ...err].join("\n");
    for (const field of [REFRESH, JWT, OPAQUE, API_KEY, "1900000000000", CHATGPT_BROWSER_METHOD, "cred_1", "oauth"]) expect(printed).not.toContain(field);
  });
});

describe("tomo login openai", () => {
  const installed: OpencodeRuntimeStatus = { state: "installed", dir: "/r", pinned: OPENCODE_SDK_VERSION, version: OPENCODE_SDK_VERSION };

  function setup(o: Partial<LoginOpenaiDeps> & { fake?: ReturnType<typeof fakeHost> } = {}) {
    const fake = o.fake ?? fakeHost();
    const { io, out } = fakeIo();
    const err: string[] = [];
    const events: string[] = [];
    const deps: LoginOpenaiDeps = {
      mode: "login", device: false,
      runtimeStatus: () => installed,
      runningPid: () => null,
      maintenanceLock: () => { events.push("maintenance"); return { release: () => events.push("maintenance released") }; },
      lock: () => { events.push("lock"); return { release: () => events.push("release") }; },
      openHost: async () => { events.push("open"); return { host: fake.host, directory: "/login" }; },
      login: runOpenaiLogin, logout: openaiLogout, scrub: withoutSecrets,
      storedSignIns: () => { events.push("read"); return []; },
      io, err: (line) => err.push(line),
      ...o,
    };
    return { deps, out, err, events, calls: fake.calls };
  }

  it.each([
    [{ state: "missing", dir: "/r", pinned: OPENCODE_SDK_VERSION }, "The OpenCode runtime is not installed. Run `tomo runtime install opencode` first."],
    [{ state: "outdated", dir: "/r", pinned: OPENCODE_SDK_VERSION, version: "2.4.0" }, /install is not usable\. Run `tomo runtime install opencode` first/],
    [{ state: "broken", dir: "/r", pinned: OPENCODE_SDK_VERSION, detail: "x" }, /install is not usable/],
  ] as Array<[OpencodeRuntimeStatus, string | RegExp]>)("says to install the runtime when it is $0.state, and loads nothing", async (status, message) => {
    for (const mode of ["login", "status", "logout"] as const) {
      const s = setup({ mode, runtimeStatus: () => status });
      expect(await runLoginOpenai(s.deps)).toBe(1);
      expect(s.err).toEqual([expect.stringMatching(message)]);
      expect(s.events).toEqual([]);
    }
  });

  it("refuses to sign in or out while Tomo runs, whatever its config says, and says what to do: the sign-in has one holder", async () => {
    for (const mode of ["login", "logout"] as const) {
      const s = setup({ mode, runningPid: () => 42 });
      expect(await runLoginOpenai(s.deps)).toBe(1);
      expect(s.err).toEqual(["Tomo is running (PID 42). Signing in to or out of ChatGPT needs Tomo stopped: run `tomo stop`, run this command again, then `tomo start`. (`tomo login openai --status` works while Tomo runs.)"]);
      expect(s.events).toEqual([]);
      expect(s.out).toEqual([]);
    }
  });

  it("refuses when another process has the state dir's host open", async () => {
    const s = setup({ lock: () => null });
    expect(await runLoginOpenai(s.deps)).toBe(1);
    expect(s.err).toEqual(["Another process has the OpenCode sign-in open (another `tomo login openai`, a `tomo runtime` command, or `tomo backup restore`). Let it finish and run this again."]);
    expect(s.events).toEqual(["maintenance", "maintenance released"]);
  });

  it("tells a second sign-in that the first one has it open, not that Tomo is starting: the first holds both locks", async () => {
    const s = setup({ maintenanceLock: () => null, lock: () => null });
    expect(await runLoginOpenai(s.deps)).toBe(1);
    expect(s.err).toEqual([expect.stringMatching(/^Another process has the OpenCode sign-in open/)]);
    expect(s.events).toEqual([]);
  });

  it("says what went wrong, in a line, when a lock cannot be taken at all, and lets go of the one it has", async () => {
    const first = setup({ maintenanceLock: () => { throw new Error(`EACCES ${LEAKY}`); } });
    expect(await runLoginOpenai(first.deps)).toBe(1);
    expect(first.err).toEqual([expect.stringMatching(/^ChatGPT sign-in could not run: EACCES/)]);
    for (const secret of SECRETS) expect(first.err.join("\n")).not.toContain(secret);
    expect(first.events).toEqual([]);

    const second = setup({ lock: () => { throw new Error("opencode.lock is not a plain file"); } });
    expect(await runLoginOpenai(second.deps)).toBe(1);
    expect(second.err).toEqual(["ChatGPT sign-in could not run: opencode.lock is not a plain file"]);
    expect(second.events).toEqual(["maintenance", "maintenance released"]);
  });

  it("does not call a sign-in complete when the host then holds none, or only one already refused", async () => {
    for (const afterComplete of [[], [{ ...SIGNED_IN, status: { status: "needs_auth", message: "refused" } }]]) {
      const s = setup({ fake: fakeHost({ afterComplete }) });
      expect(await runLoginOpenai(s.deps)).toBe(1);
      expect(s.err).toEqual(["ChatGPT sign-in failed: OpenCode said it was complete, but it holds no valid sign-in.", "Run `tomo login openai` to try again."]);
      expect(s.out.join("\n")).not.toMatch(/Signed in|tomo start/);
    }
  });

  it("ends --logout at Ctrl-C while it waits for the host, and removes nothing", async () => {
    for (const mode of ["logout"] as const) {
      const abort = new AbortController();
      const fake = fakeHost({ lateBy: Number.POSITIVE_INFINITY, connections: [SIGNED_IN] });
      const s = setup({ mode, fake });
      let sleeps = 0;
      s.deps.io = { ...s.deps.io, signal: abort.signal, sleep: async () => { if (++sleeps === 3) abort.abort(); } };
      expect(await runLoginOpenai(s.deps)).toBe(130);
      expect(s.err).toEqual(["Cancelled."]);
      expect(sleeps).toBe(3);
      expect(fake.calls.some((c) => c.startsWith("remove"))).toBe(false);
      expect(s.events.slice(-2)).toEqual(["release", "maintenance released"]);
    }
  });

  it("ends --logout at once when Ctrl-C came before its first wait", async () => {
    const abort = new AbortController();
    abort.abort();
    const fake = fakeHost({ lateBy: Number.POSITIVE_INFINITY, connections: [SIGNED_IN] });
    const s = setup({ mode: "logout", fake });
    let sleeps = 0;
    s.deps.io = { ...s.deps.io, signal: abort.signal, sleep: async () => { sleeps++; } };
    expect(await runLoginOpenai(s.deps)).toBe(130);
    expect([s.err, sleeps]).toEqual([["Cancelled."], 0]);
  });

  it("says who signed in only when the host names them", async () => {
    const s = setup({ login: async () => ({ outcome: "complete", signIns: [{ id: "cred_2", label: "ChatGPT" }] }) });
    expect(await runLoginOpenai(s.deps)).toBe(0);
    expect(s.out).toEqual(["Signed in to ChatGPT.", "Start Tomo with `tomo start`."]);
  });

  it("refuses to sign in or out when Tomo's maintenance lock is taken though no pid file says so: a Tomo starting, or a restore swapping data/", async () => {
    for (const mode of ["login", "logout"] as const) {
      const s = setup({ mode, maintenanceLock: () => null });
      expect(await runLoginOpenai(s.deps)).toBe(1);
      expect(s.err).toEqual(["Tomo is running or starting, or a maintenance command (`tomo backup restore`, `tomo db repair`) is. Run `tomo stop` (or let the command finish), run this command again, then `tomo start`."]);
      // The state lock was free (so it is no sign-in that holds the first one), and is let go again.
      expect(s.events).toEqual(["lock", "release"]);
      expect(s.out).toEqual([]);
    }
  });

  it("signs in with Tomo stopped, and closes the host before letting go of the lock", async () => {
    const fake = fakeHost();
    const s = setup({ fake });
    // A close that takes a while: the locks must outlast it, not just its start.
    fake.host.close = async () => {
      s.events.push("closing");
      await new Promise((resolve) => setTimeout(resolve, 5));
      s.events.push("closed");
      fake.calls.push("close");
    };
    expect(await runLoginOpenai(s.deps)).toBe(0);
    expect(s.out.slice(-2)).toEqual(["Signed in to ChatGPT as sam@example.com.", "Start Tomo with `tomo start`."]);
    expect(s.err).toEqual([]);
    expect(s.events).toEqual(["maintenance", "lock", "open", "closing", "closed", "release", "maintenance released"]);
    expect(s.calls.at(-1)).toBe("close");
  });

  it.each([
    ["failed", [{ status: "failed", message: "access_denied" }], 1, ["ChatGPT sign-in failed: access_denied", "Run `tomo login openai` to try again."]],
    ["expired", [{ status: "expired" }], 1, ["The sign-in was not finished in time. Run `tomo login openai` to try again."]],
  ] as Array<[string, LoginAttemptStatus[], number, string[]]>)("exits non-zero when the sign-in %s, and still closes and unlocks", async (_name, statuses, code, err) => {
    const s = setup({ fake: fakeHost({ statuses }) });
    expect(await runLoginOpenai(s.deps)).toBe(code);
    expect(s.err).toEqual(err);
    expect(s.out.some((line) => line.startsWith("Signed in"))).toBe(false);
    expect(s.events).toEqual(["maintenance", "lock", "open", "release", "maintenance released"]);
    expect(s.calls.at(-1)).toBe("close");
  });

  it("exits 130 when the owner gives up", async () => {
    const s = setup({ login: async () => ({ outcome: "cancelled" }) });
    expect(await runLoginOpenai(s.deps)).toBe(130);
    expect(s.err).toEqual(["Sign-in cancelled."]);
    expect(s.events).toEqual(["maintenance", "lock", "open", "release", "maintenance released"]);
  });

  it("--status reads what is stored, with Tomo running: no pid check, no lock, no host", async () => {
    const untouchable = () => { throw new Error("--status must not touch this"); };
    const strict = { runningPid: untouchable, maintenanceLock: untouchable, lock: untouchable, openHost: untouchable };
    const none = setup({ mode: "status", ...strict });
    expect(await runLoginOpenai(none.deps)).toBe(1);
    expect(none.out).toEqual(["Not signed in to ChatGPT. Run `tomo login openai`."]);
    expect(none.err).toEqual([]);
    expect(none.events).toEqual(["read"]);

    const two = setup({ mode: "status", ...strict, storedSignIns: () => [{ label: "ChatGPT" }, {}] });
    expect(await runLoginOpenai(two.deps)).toBe(0);
    expect(two.out).toEqual([
      "Signed in to ChatGPT (ChatGPT).",
      "Signed in to ChatGPT.",
      "Whether it still works is known only when Tomo uses it: a stored sign-in can have been revoked since.",
    ]);
    expect(two.err).toEqual([]);
    expect(two.calls).toEqual([]);
  });

  it("--status says it cannot read the store, naming the file, and never that nobody is signed in", async () => {
    const s = setup({ mode: "status", storedSignIns: () => { throw new SignInStoreError("/h/.tomo/data/opencode/state/sessions.db", `no such column: method_id ${LEAKY}`); } });
    expect(await runLoginOpenai(s.deps)).toBe(1);
    expect(s.out).toEqual([]);
    expect(s.err).toEqual([expect.stringMatching(/^Cannot read the ChatGPT sign-in from \/h\/\.tomo\/data\/opencode\/state\/sessions\.db: no such column: method_id/)]);
    for (const secret of SECRETS) expect(s.err.join("\n")).not.toContain(secret);
    const other = setup({ mode: "status", storedSignIns: () => { throw new Error(`EACCES ${LEAKY}`); } });
    expect(await runLoginOpenai(other.deps)).toBe(1);
    expect(other.err).toEqual([expect.stringMatching(/^Cannot read the ChatGPT sign-in: EACCES/)]);
    for (const secret of SECRETS) expect(other.err.join("\n")).not.toContain(secret);
  });

  it("--logout removes the sign-in, and is not an error when there is none", async () => {
    const none = setup({ mode: "logout" });
    expect(await runLoginOpenai(none.deps)).toBe(0);
    expect(none.out).toEqual(["Not signed in to ChatGPT: nothing to sign out of."]);
    const one = setup({ mode: "logout", fake: fakeHost({ connections: [SIGNED_IN] }) });
    expect(await runLoginOpenai(one.deps)).toBe(0);
    expect(one.out).toEqual(["Signed out of ChatGPT."]);
    expect(one.calls).toEqual(["get openai", "remove cred_1", "close"]);
  });

  it("never prints a token, whatever the host says or throws", async () => {
    const leakyConnections: LoginConnection[] = [{ type: "credential", id: "cred_1", method: "oauth", label: `label ${LEAKY}`, experimental: { identity: `id ${JWT}` }, status: { status: "needs_auth", message: LEAKY } }];
    const throwing = (): LoginHost => {
      const fail = async () => { throw new Error(LEAKY); };
      return { integration: { get: fail, oauth: { connect: fail, status: fail, cancel: fail } }, credential: { remove: fail }, close: fail };
    };
    const runs: Array<Partial<LoginOpenaiDeps> & { fake?: ReturnType<typeof fakeHost> }> = [
      { fake: fakeHost({ statuses: [{ status: "failed", message: LEAKY }] }) },
      { fake: fakeHost({ statuses: [new Error(LEAKY)] }) },
      { fake: fakeHost({ afterComplete: leakyConnections }) },
      { device: true, fake: fakeHost({ attempt: { instructions: LEAKY } }) },
      { fake: fakeHost({ attempt: { url: `ftp://x/${REFRESH}` } }) },
      { fake: fakeHost({ attempt: { url: `https://auth.openai.com/authorize?refresh_token=${REFRESH}` } }) },
      { device: true, fake: fakeHost({ attempt: { url: `https://example.net/${OPAQUE}?access_token=${JWT}` } }) },
      { fake: fakeHost({ methods: [{ id: REFRESH, type: "oauth" }] }) },
      { mode: "logout", fake: fakeHost({ connections: leakyConnections }) },
      { openHost: async () => { throw new Error(LEAKY); } },
      ...(["login", "logout"] as const).map((mode) => ({ mode, openHost: async () => ({ host: throwing(), directory: "/login" }) })),
    ];
    for (const run of runs) {
      const s = setup(run);
      // A host that never answers its `get` would wait out the 20 s: one sleep is a minute here.
      const sleep = s.deps.io.sleep;
      s.deps.io.sleep = (ms) => sleep(ms * 240);
      await runLoginOpenai(s.deps);
      const printed = [...s.out, ...s.err].join("\n");
      for (const secret of SECRETS) expect(printed, printed).not.toContain(secret);
      expect(s.events.at(-1)).toBe("maintenance released");
    }
    // --status, with a label that carries what a token looks like.
    const status = setup({ mode: "status", storedSignIns: () => [{ label: `label ${LEAKY}` }] });
    expect(await runLoginOpenai(status.deps)).toBe(0);
    for (const secret of SECRETS) expect([...status.out, ...status.err].join("\n")).not.toContain(secret);
  });
});

describe("tomo login, for Claude, is what it was", () => {
  const run = (o: { method?: string; login?: boolean; pid?: number | null }) => {
    const out: string[] = [];
    const err: string[] = [];
    const login = vi.fn(() => o.login ?? true);
    const code = runLogin({ authMethod: () => o.method ?? "oauth", login, runningPid: () => o.pid ?? null, out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err, logins: login.mock.calls.length };
  };

  it("prints the same lines, word for word, in each of its four endings", () => {
    expect(run({ method: "api-key" })).toEqual({ code: 0, logins: 0, err: [], out: ["Tomo is set to use an Anthropic API key (in config.json, or ANTHROPIC_API_KEY in this terminal), so it needs no Claude login. Change that in `tomo config` → Anthropic authentication."] });
    expect(run({ login: false })).toEqual({ code: 1, logins: 1, out: [], err: ["Claude login did not finish. Run `tomo login` to try again."] });
    expect(run({ pid: 42 })).toEqual({ code: 0, logins: 1, err: [], out: ["Logged in to Claude. Run `tomo restart` so the running Tomo uses it."] });
    expect(run({})).toEqual({ code: 0, logins: 1, err: [], out: ["Logged in to Claude. Start Tomo with `tomo start`."] });
  });
});
