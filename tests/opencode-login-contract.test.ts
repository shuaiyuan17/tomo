// `tomo login openai` against the REAL pinned @opencode/sdk, as far as it can
// go with nobody at a browser: the calls it makes exist, the OpenAI
// integration offers the two ChatGPT sign-ins by the ids Tomo asks for, a
// flow starts and can be cancelled, and an empty store reads as "not signed
// in". No sign-in is made; all credentials stored here use fake values.
//
// Skipped when the package is not installed, like tests/opencode-contract.test.ts.
// The device-code flow asks auth.openai.com for a code, so it runs only with
// TOMO_OPENCODE_LOGIN_NETWORK=1; the browser flow needs no network to start.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chooseOpencodeModel } from "../src/cli/init-opencode.js";
import { scriptedPrompts } from "./helpers/scripted-prompts.js";
import { runLoginOpenai, type LoginOpenaiDeps } from "../src/cli/login-openai.js";
import {
  openaiLogout, openaiSignIns, openLoginHost, readStoredOpenaiSignIns, runOpenaiLogin, withoutSecrets, LOGIN_HOST_CALLS,
  type LoginIo,
} from "../src/runtime/opencode/index.js";
import { hostCreateOptions } from "../src/runtime/opencode/host.js";
import { loadOpencode } from "../src/runtime/opencode/load.js";
import { CHATGPT_BROWSER_METHOD, CHATGPT_DEVICE_METHOD, OPENAI_INTEGRATION } from "../src/runtime/opencode/login.js";
import { opencodeDataDir, opencodeStateDir } from "../src/runtime/opencode/install.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));
const network = process.env.TOMO_OPENCODE_LOGIN_NETWORK === "1";

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed).toBe(true);
});

describe.skipIf(!installed)("signing in on the pinned @opencode/sdk", () => {
  let tomoHome = "";
  let host: Awaited<ReturnType<typeof openLoginHost>>["host"];
  let directory = "";
  const requested: string[] = [];
  const realFetch = globalThis.fetch;

  /** Real time, except that `jumpAfterPolls` polls in, the clock is past any attempt's deadline. */
  function io(o: { abortAfterSleeps?: number; jumpAfterSleeps?: number } = {}) {
    const out: string[] = [];
    const opened: string[] = [];
    const abort = new AbortController();
    let sleeps = 0;
    let jump = 0;
    const value: LoginIo = {
      out: (line) => out.push(line),
      sleep: async () => {
        sleeps++;
        if (sleeps === o.abortAfterSleeps) abort.abort();
        if (sleeps === o.jumpAfterSleeps) jump = 3_600_000;
        await new Promise((resolve) => setTimeout(resolve, 50));
      },
      now: () => Date.now() + jump,
      openUrl: (url) => opened.push(url),
      signal: abort.signal,
    };
    return { io: value, out, opened };
  }

  beforeAll(async () => {
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tomoHome = join(realpathSync(mkdtempSync(join(cache, "tomo-opencode-login-contract-"))), ".tomo");
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requested.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return realFetch(input, init);
    }) as typeof fetch;
    ({ host, directory } = await openLoginHost({ runtimeDir: RUNTIME_DIR, dataDir: opencodeDataDir(tomoHome), stateDir: opencodeStateDir(tomoHome) }));
  }, 120_000);

  afterAll(async () => {
    await host?.close().catch(() => {});
    globalThis.fetch = realFetch;
    if (tomoHome) rmSync(dirname(tomoHome), { recursive: true, force: true });
  });

  it("opens the database the daemon's host would, in a folder only the owner can read", () => {
    const stateDir = opencodeStateDir(tomoHome);
    const daemon = hostCreateOptions({ stateDir, workspaceDir: "/workspace", plugin: { id: "x", setup: () => {} }, log: () => {} }) as { database: { path: string } };
    expect(daemon.database.path).toBe(join(stateDir, "sessions.db"));
    expect(statSync(daemon.database.path).isFile()).toBe(true);
    expect(statSync(daemon.database.path).mode & 0o077).toBe(0);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(LOGIN_HOST_CALLS.length).toBe(8);
  });

  it("reads an empty store as not signed in, and signs out of nothing", async () => {
    expect(await openaiSignIns(host, directory, io().io)).toEqual([]);
    expect(await openaiLogout(host, directory, io().io)).toBe(0);
  });

  it("offers both ChatGPT sign-ins under the ids Tomo asks for", async () => {
    const { data } = await host.integration.get({ integrationID: OPENAI_INTEGRATION, location: { directory } });
    const oauth = data.methods.filter((m) => m.type === "oauth").map((m) => m.id);
    expect(oauth).toContain(CHATGPT_BROWSER_METHOD);
    expect(oauth).toContain(CHATGPT_DEVICE_METHOD);
    expect(data.connections).toEqual([]);
  });

  it("starts the browser sign-in with a link to OpenAI and nothing sent anywhere, and cancels it when the owner gives up", async () => {
    const before = requested.length;
    const run = io({ abortAfterSleeps: 3 });
    expect(await runOpenaiLogin(host, directory, { device: false }, run.io)).toEqual({ outcome: "cancelled" });
    expect(run.out.length).toBe(3);
    const link = run.out[1].trim();
    expect(link).toMatch(/^https:\/\/auth\.openai\.com\//);
    // The answer comes back to this machine.
    expect(new URL(link).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(run.opened).toEqual([link]);
    expect(requested.slice(before).filter((url) => !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))).toEqual([]);
    expect(await openaiSignIns(host, directory, io().io)).toEqual([]);
  });

  it("ChatGPT setup in `tomo init` opens the link it prints", async () => {
    const opened: string[] = [];
    const { port } = scriptedPrompts({ select: ["browser"] });
    // Giving up is Ctrl-C, which the setup listens for.
    const done = chooseOpencodeModel(port, "openai", { host, directory }, (url) => { opened.push(url); setTimeout(() => process.emit("SIGINT"), 0); });
    expect(await done).toBeNull();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^https:\/\/auth\.openai\.com\//);
  }, 30_000);

  it("gives a pending attempt a deadline, and forgets it once it is cancelled", async () => {
    const where = { integrationID: OPENAI_INTEGRATION, location: { directory } };
    const { data: attempt } = await host.integration.oauth.connect({ ...where, methodID: CHATGPT_BROWSER_METHOD });
    expect(typeof attempt.attemptID).toBe("string");
    expect(attempt.time.expires).toBeGreaterThan(Date.now());
    expect((await host.integration.oauth.status({ ...where, attemptID: attempt.attemptID })).data.status).toBe("pending");
    await host.integration.oauth.cancel({ ...where, attemptID: attempt.attemptID });
    await expect(host.integration.oauth.status({ ...where, attemptID: attempt.attemptID })).rejects.toThrow(/not found/i);
  });

  it("calls an attempt left pending past its deadline expired, and cancels it", async () => {
    expect(await runOpenaiLogin(host, directory, { device: false }, io({ jumpAfterSleeps: 2 }).io)).toEqual({ outcome: "expired" });
  });

  it.skipIf(!network)("starts the device-code sign-in with OpenAI's device page and a code (network)", async () => {
    const run = io({ abortAfterSleeps: 2 });
    expect(await runOpenaiLogin(host, directory, { device: true }, run.io)).toEqual({ outcome: "cancelled" });
    expect(run.out[1].trim()).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(run.out[2]).toMatch(/^ {2}Code: [A-Z0-9]{4}-[A-Z0-9]{4,6}$/);
    expect(run.opened).toEqual([]);
  }, 60_000);

  it("Gemini setup saves a key in the daemon store and reuses it after reopening", async () => {
    const model = "google/gemini-flash-latest";
    const first = scriptedPrompts({ password: [" ", "fake-gemini-value"], select: [model] });
    const select = first.port.select;
    first.port.select = async (opts) => {
      expect(opts.options[0].value).toBe(model);
      expect(opts.options.every((o) => o.value.startsWith("google/gemini-"))).toBe(true);
      return select(opts);
    };
    expect(await chooseOpencodeModel(first.port, "google", { host, directory })).toBe(model);
    expect(first.logs.join(" ")).not.toContain("fake-gemini-value");
    await host.close();
    ({ host, directory } = await openLoginHost({ runtimeDir: RUNTIME_DIR, dataDir: opencodeDataDir(tomoHome), stateDir: opencodeStateDir(tomoHome) }));
    const again = scriptedPrompts({ confirm: [true], select: [model] });
    expect(await chooseOpencodeModel(again.port, "google", { host, directory })).toBe(model);
    expect(again.remaining.confirm).toEqual([]);
  }, 60_000);

  it("--status reads the credential table the host writes, beside the open host: the active OAuth sign-in only, and nothing of any value", async () => {
    // Use the full API to create and activate synthetic OAuth credentials.
    await host.close();
    const stateDir = opencodeStateDir(tomoHome);
    const mod = await loadOpencode({ runtimeDir: RUNTIME_DIR, dataDir: opencodeDataDir(tomoHome) });
    const raw = await mod.OpenCode.create(hostCreateOptions({ stateDir, workspaceDir: directory, plugin: { id: "tomo-test", setup: () => {} }, log: () => {}, fetchModels: false })) as unknown as {
      credential: { create(input: unknown): Promise<{ id: string; active: boolean }>; activate(input: { credentialID: string }): Promise<void>; list(): Promise<Array<{ id: string; active: boolean }>> };
      close(): Promise<void>;
    };
    const fake = { refresh: "rt_FakeRefreshTokenForTomoContractTest0123", access: "eyJhbGciOiJub25lIn0.eyJmYWtlIjoidG9tbyJ9.ZmFrZXNpZ25hdHVyZQ", key: "sk-fakeKeyForTomoContractTest0123456789", account: "acct_fake_tomo_contract_0123456789" };
    try {
      const oauth = await raw.credential.create({ integrationID: OPENAI_INTEGRATION, label: "ChatGPT (contract test)", value: { type: "oauth", methodID: CHATGPT_BROWSER_METHOD, refresh: fake.refresh, access: fake.access, expires: Date.now() + 3_600_000, metadata: { accountId: fake.account } } });
      const key = await raw.credential.create({ integrationID: OPENAI_INTEGRATION, label: "an API key", value: { type: "key", key: fake.key } });
      // The newer credential is the active one; OpenCode keeps the older one, inactive.
      const active = (await raw.credential.list()).map((c) => [c.id, c.active]);
      expect(active.filter(([id]) => id === key.id || id === oauth.id)).toHaveLength(2);
      expect(active).toContainEqual([key.id, true]);
      expect(active).toContainEqual([oauth.id, false]);

      // The host is still open: the read-only reader is a second, concurrent reader of its database.
      expect(readStoredOpenaiSignIns(stateDir)).toEqual([]);
      await raw.credential.activate({ credentialID: oauth.id });
      const signIns = readStoredOpenaiSignIns(stateDir);
      expect(signIns).toEqual([{ label: "ChatGPT (contract test)" }]);

      const out: string[] = [];
      const err: string[] = [];
      const code = await runLoginOpenai({
        mode: "status", device: false,
        runtimeStatus: () => ({ state: "installed", dir: RUNTIME_DIR, pinned: "", version: "" }),
        storedSignIns: () => readStoredOpenaiSignIns(stateDir),
        scrub: withoutSecrets,
        io: { ...io().io, out: (line: string) => out.push(line) },
        err: (line: string) => err.push(line),
      } as unknown as LoginOpenaiDeps);
      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(out[0]).toBe("Signed in to ChatGPT (ChatGPT (contract test)).");
      const printed = [...out, ...err, JSON.stringify(signIns)].join("\n");
      for (const value of Object.values(fake)) expect(printed).not.toContain(value);
    } finally {
      await raw.close();
    }
  });

  it("keeps OpenCode's own folders under Tomo's data dir", () => {
    expect(existsSync(join(opencodeDataDir(tomoHome), "xdg", "data"))).toBe(true);
    expect(existsSync(join(opencodeDataDir(tomoHome), "login"))).toBe(true);
  });
});
