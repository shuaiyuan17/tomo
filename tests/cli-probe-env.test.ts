import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { buildSdkEnv } from "../src/agent/sdk-options.js";
import { subscriptionProfileEnv } from "../src/agent/subscription-profiles.js";
import { CLI_CREDENTIAL_ENV } from "../src/agent/cli-credential-env.js";
import { closeProbes, fakeApi, toolResults, waitFor, type FakeMessagesApi } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { cliCredentialInventory, cliReadsEnv } from "./helpers/cli-binary.js";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// The env and inline settings Tomo hands the REAL CLI, one by one: that the
// CLI reads each name, and, where an offline turn can show it, that each does
// what Tomo set it for. Every behaviour probe has a control run with Tomo's
// choice undone, so a setting that stops working fails the probe instead of
// passing on nothing. docs/cli-contract.md, inventory section 4.

afterEach(closeProbes);
beforeEach(() => { config.web = { ...config.web, enabled: false }; });

const OWNER = "dm:owner";
const GROUP = "telegram:-100271";
const TASK = "task:probe1";
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

/** The env names Tomo sets on a CLI, over the sessions it builds, beside the ones it removes. */
function namesTomoSets(): string[] {
  const builds = [
    buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-4-6", sessionKey: OWNER }),
    buildSdkEnv({ disableAutoCompact: true, model: "claude-sonnet-4-6", sessionKey: GROUP, groupSteered: true, cliTempDir: "/probe-temp" }),
    buildSdkEnv({ disableAutoCompact: false, model: "claude-sonnet-4-6", sessionKey: TASK, unattended: true }),
  ];
  const set = new Set(builds.flatMap((env) => Object.keys(env).filter((name) => env[name] !== undefined && env[name] !== process.env[name])));
  // Set only with `subsessions.maxContextTokens` configured.
  set.add("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  // Tomo's own, for the shell and `tomo` commands, not the CLI's.
  return [...set].filter((name) => !name.startsWith("TOMO_")).sort();
}

const REMOVED = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_PLUGIN_DIRS"];

/** Today's behaviour, pinned: a fix flips one and its test says so. */
const PINNED = {
  /** Names Tomo sets that this CLI does not read. */
  unreadNames: ["CLAUDE_CODE_SILENT_TURN_REMINDER"],
  /**
   * A task's turn that ends with no text is answered by the CLI with "Your
   * previous response had no visible output": the re-prompt Tomo's
   * `CLAUDE_CODE_SILENT_TURN_REMINDER=0` was meant to stop. Neither that name
   * nor the `_TURNS`, `_SECONDS` and `_TEXT` names this CLI reads stop it.
   */
  taskGetsSilentTurnReminder: true,
};

describe("the env names Tomo hands the CLI", () => {
  it("each one Tomo sets or removes is a name this CLI reads", () => {
    const names = [...namesTomoSets(), ...REMOVED];
    expect(names.filter((name) => !cliReadsEnv(name)), "Tomo sets a name the CLI does not read: it does nothing. Find the name this CLI uses (strings in its binary) and set that").toEqual(PINNED.unreadNames);
    // The check is not vacuous: a name the CLI has never had is not read.
    expect(cliReadsEnv("CLAUDE_CODE_PROBE_NOT_A_NAME")).toBe(false);
  });

  it("the credential and provider names this CLI reads are the ones last reviewed, each decided, and a profile's CLI keeps only those passed", () => {
    const { seen, added, gone } = cliCredentialInventory(CLI_CONTRACT.credentialEnv);
    expect({ added, gone }, "The CLI reads other credential or provider names. For each added one: what does it do (probe it)? Decide it in CLI_CREDENTIAL_ENV (src/agent/cli-credential-env.ts), then update credentialEnv in tests/fixtures/cli-contract.json").toEqual({ added: [], gone: [] });
    // The recorded list is every platform's build at once: what this build shows is in it, and each name in it is decided.
    const names = [...new Set([...seen, ...CLI_CONTRACT.credentialEnv])].sort();
    expect(names.filter((name) => !(name in CLI_CREDENTIAL_ENV)), "A credential name the CLI reads is not decided: add it to CLI_CREDENTIAL_ENV with its scope and why (stripped when in doubt)").toEqual([]);
    const base = Object.fromEntries(names.map((name) => [name, "probe"]));
    const kept = Object.keys(subscriptionProfileEnv({ name: "probe", configDir: "/probe-profile" } as never, base)).filter((name) => names.includes(name)).sort();
    expect(kept).toEqual(names.filter((name) => CLI_CREDENTIAL_ENV[name]![0] === "pass"));
  });
});

/**
 * The SDK's own list of the CLI's credential names: `sdk.mjs` exports the
 * CLI's env names in esbuild blocks (`var X={};Do(X,{NAME:()=>…,…})`), one of
 * them the credentials. Found by a member, since the minified names change
 * between builds; a bundle without it fails here, not silently.
 */
function sdkCredentialNames(): string[] {
  const sdk = readFileSync(join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")), "sdk.mjs"), "utf8");
  const blocks = [...sdk.matchAll(/var ([\w$]+)=\{\};[\w$]+\(\1,\{([^}]*)\}\)/g)]
    .map((block) => [...block[2]!.matchAll(/([A-Z_][A-Z0-9_]*):\(\)=>/g)].map((name) => name[1]!));
  const credentials = blocks.find((names) => names.includes("CLAUDE_CODE_OAUTH_TOKEN"));
  if (!credentials) throw new Error("sdk.mjs has no export block of env names holding CLAUDE_CODE_OAUTH_TOKEN: find the SDK's credential list again");
  return credentials;
}

/** In the SDK's credential list, and not a credential Tomo decides, with why. */
const SDK_LISTED_NOT_A_CREDENTIAL: Record<string, string> = {
  CLAUDE_CODE_FULL_SIGN_IN_LINK: "how `claude auth login` prints its link; Tomo sets it for /login",
};

describe("the env names Tomo hands the CLI, against the SDK's own list", () => {
  it("each name in the SDK's credential list is decided in CLI_CREDENTIAL_ENV, but a cloud provider's own, a duration, or one reviewed as no credential", () => {
    const listed = sdkCredentialNames();
    expect(listed.length).toBeGreaterThan(40);
    const undecided = listed.filter((name) => !(name in CLI_CREDENTIAL_ENV)
      && !/^(?:AWS|GOOGLE|AZURE|GCE|CLOUDSDK|CLOUD_ML)_/.test(name) && !name.endsWith("_MS") && !(name in SDK_LISTED_NOT_A_CREDENTIAL));
    expect(undecided, "The SDK lists these as the CLI's credentials: decide each in CLI_CREDENTIAL_ENV (stripped when in doubt)").toEqual([]);
    expect(Object.keys(SDK_LISTED_NOT_A_CREDENTIAL).filter((name) => !listed.includes(name)), "no longer in the SDK's list: drop it here").toEqual([]);
  });
});

/** Answers each reply in turn, then waits for the result; the requests answered, in order. */
async function turn(api: FakeMessagesApi, s: { frame: (what: string, met: (frame: { type: string }) => boolean) => Promise<unknown> }, replies: Parameters<FakeMessagesApi["answer"]>[0][]) {
  const requests = [];
  for (const reply of replies) requests.push(await api.answer(reply));
  await s.frame("the result", (frame) => frame.type === "result");
  return requests;
}

describe("what each setting does, against a control with Tomo's choice undone", { timeout: 60_000 }, () => {
  it("CLAUDE_CODE_DISABLE_FILE_MENTIONS: a group typing @memory/private/… gets nothing pasted into its prompt", async () => {
    put(join(config.workspaceDir, "memory", "private", "secret.md"), "PRIVATE-MARK-91\n");
    const leaked = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, GROUP, {}, { env });
      s.send("[telegram] what is in @memory/private/secret.md");
      const [first] = await turn(api, s, [{ text: "ok" }]);
      return first!.text.includes("PRIVATE-MARK-91");
    };
    expect(await leaked({})).toBe(false);
    expect(await leaked({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: undefined }), "control: without the variable the CLI pastes the file").toBe(true);
  });

  it("disableSkillShellExecution: a skill's `!` command is not run in a group's session", async () => {
    put(join(config.workspaceDir, ".claude", "skills", "probe", "SKILL.md"), "---\nname: probe\ndescription: A probe skill.\n---\nOutput: !`echo SKILL-RAN-$((6*7))`\n");
    const ran = async (adjust?: (options: Record<string, unknown>) => Record<string, unknown>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, GROUP, {}, adjust ? { adjust: adjust as never } : {});
      s.send("[telegram] go");
      const [, second] = await turn(api, s, [{ calls: [{ name: "Skill", input: { skill: "probe" } }] }, { text: "done" }]);
      return second!.text.includes("SKILL-RAN-42");
    };
    expect(await ran()).toBe(false);
    const withShell = (options: Record<string, unknown>) => {
      const settings = { ...(options.settings as Record<string, unknown>) };
      delete settings.disableSkillShellExecution;
      return { ...options, settings };
    };
    expect(await ran(withShell), "control: with the setting gone the CLI runs the command").toBe(true);
  });

  it("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1: a task's subagent is offered no Agent tool", async () => {
    const subagentTools = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, TASK, {}, { env });
      s.send("go");
      await api.answer({ calls: [{ name: "Agent", input: { description: "probe", prompt: "SUBPROMPT", subagent_type: "general-purpose", run_in_background: false } }] });
      const sub = await api.request(2);
      expect(sub.text).toContain("SUBPROMPT");
      const names = (sub.body.tools ?? []).map((tool) => tool.name);
      await turn(api, s, [{ text: "sub done" }, { text: "main done" }]);
      return names;
    };
    expect(await subagentTools({})).not.toContain("Agent");
    expect(await subagentTools({ CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: undefined }), "control: without the cap a subagent can spawn").toContain("Agent");
  });

  it("CLAUDE_CODE_SILENT_TURN_REMINDER=0 (a task): a turn with no text still gets the CLI's re-prompt", async () => {
    const api = await fakeApi();
    const s = openTomoSession(api, TASK);
    s.send("go");
    await api.answer({ calls: [{ name: "Read", input: { file_path: "/nonexistent" } }] });
    await api.answer({ text: "" });
    // The reminder comes as a request of its own, or not at all: the turn ends either way.
    await waitFor("a third request or the turn's end", () => api.requests.length >= 3 || s.frames.some((frame) => frame.type === "result"), s.trace);
    const reminded = api.requests.length >= 3 && api.requests[2]!.text.includes("Your previous response had no visible output");
    if (api.requests.length >= 3) await turn(api, s, [{ text: "done" }]);
    expect(reminded).toBe(PINNED.taskGetsSilentTurnReminder);
  });

  it("ENABLE_PROMPT_CACHING_1H: requests ask for the one-hour cache", async () => {
    const ttl = async (env: Record<string, string | undefined>) => {
      const api = await fakeApi();
      const s = openTomoSession(api, OWNER, {}, { env });
      s.send("go");
      const [first] = await turn(api, s, [{ text: "ok" }]);
      return first!.text.includes("\"ttl\":\"1h\"");
    };
    expect(await ttl({})).toBe(true);
    expect(await ttl({ ENABLE_PROMPT_CACHING_1H: undefined }), "control: without it the cache is the default five minutes").toBe(false);
  });
});


/** The profile login's stand-in: an OAuth token, sent as the CLI sends a subscription's. */
const LOGIN = "sk-ant-oat01-probe-login";
const PROFILE = { name: "probe", configDir: "/probe-profile" };

/**
 * A fake value per name Tomo strips from `scopes`, shaped for the CLI to act
 * on: a URL to `elsewhere`, a descriptor number, a switch, or a marked token.
 * Not ANTHROPIC_BASE_URL or ANTHROPIC_API_KEY: the probe's CLI needs the one
 * to reach the stand-in, and the other is what the session's own auth sets
 * (the session-options pin holds both).
 */
function fakeCredentialEnv(elsewhere: string, scopes: readonly string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(CLI_CREDENTIAL_ENV)
    .filter(([name, [scope]]) => scopes.includes(scope) && name !== "ANTHROPIC_BASE_URL" && name !== "ANTHROPIC_API_KEY")
    .map(([name]) => [name,
      /^CLAUDE_CODE_USE_|^_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL$|^CLAUDE_CODE_(?:PROVIDER_MANAGED_BY_HOST|LAUNCHER_RUNS_API_KEY_HELPER)$/.test(name) ? "1"
        : /(?:_URL|_BASE)$/.test(name) ? elsewhere
          : /(?:_FD|FILE_DESCRIPTOR)$/.test(name) ? "9"
            : `probe-fake-${name}`]));
}

describe("credentials in the daemon's environment, against the CLI a session gets", { timeout: 60_000 }, () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  /** Each request's auth, and any header that carries a fake value. */
  const auth = (api: FakeMessagesApi) => api.requests.map((request) => ({
    authorization: request.headers.authorization,
    apiKey: request.headers["x-api-key"],
    fake: Object.entries(request.headers).filter(([, value]) => String(value).includes("probe-fake")).map(([name]) => name),
  }));

  it("a subscription profile's CLI inherits none it must not: it signs in with its own login, calls the stand-in, and its shell sees none", async () => {
    const api = await fakeApi();
    const elsewhere = await fakeApi();
    const fakes = fakeCredentialEnv(elsewhere.url, ["every", "profile"]);
    for (const [name, value] of Object.entries(fakes)) vi.stubEnv(name, value);
    const s = openTomoSession(api, OWNER, { subscriptionProfile: PROFILE }, { inherit: Object.keys(fakes), env: { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: LOGIN } });
    expect(Object.keys(fakes).filter((name) => s.options.env?.[name] !== undefined), "Tomo hands these to a profile's CLI").toEqual([]);
    s.send("go");
    const [, second] = await turn(api, s, [{ calls: [{ name: "Bash", input: { command: "env" } }] }, { text: "done" }]);
    const shell = toolResults(second!)[0]!;
    expect(shell.isError).toBe(false);
    expect(shell.text).toContain("PATH=");
    expect(shell.text).not.toContain("probe-fake");
    expect(shell.text).not.toContain(elsewhere.url);
    expect(auth(api)).toEqual(api.requests.map(() => ({ authorization: `Bearer ${LOGIN}`, apiKey: undefined, fake: [] })));
    expect([...elsewhere.requests, ...elsewhere.side, ...elsewhere.other]).toEqual([]);
  });

  it("ANTHROPIC_UNIX_SOCKET: a subscription profile's session calls the API it was given, and nothing reaches the socket", async () => {
    // The socket's path must fit a unix socket's (about 100 bytes): not under the probe's dirs.
    const dir = mkdtempSync(join(tmpdir(), "sock-"));
    const socketRequests: string[] = [];
    const server: Server = createServer((request, response) => {
      socketRequests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "probe socket" } }));
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "api.sock"), resolve));
    try {
      const api = await fakeApi();
      vi.stubEnv("ANTHROPIC_UNIX_SOCKET", join(dir, "api.sock"));
      const s = openTomoSession(api, OWNER, { subscriptionProfile: PROFILE }, { inherit: ["ANTHROPIC_UNIX_SOCKET"], env: { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: LOGIN } });
      expect(s.options.env?.ANTHROPIC_UNIX_SOCKET, "Tomo hands it to a profile's CLI").toBeUndefined();
      s.send("go");
      await waitFor("a request, to the API or the socket", () => api.requests.length > 0 || socketRequests.length > 0, s.trace);
      expect(socketRequests, "the CLI sent its model call, with the login, to the socket").toEqual([]);
      await turn(api, s, [{ text: "done" }]);
      expect(auth(api)).toEqual([{ authorization: `Bearer ${LOGIN}`, apiKey: undefined, fake: [] }]);
      expect(socketRequests).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a group's session on the default login inherits none of those no CLI gets, and signs in with that login", async () => {
    const api = await fakeApi();
    const elsewhere = await fakeApi();
    const fakes = fakeCredentialEnv(elsewhere.url, ["every"]);
    for (const [name, value] of Object.entries(fakes)) vi.stubEnv(name, value);
    const s = openTomoSession(api, GROUP, {}, { inherit: Object.keys(fakes), env: { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: LOGIN } });
    expect(Object.keys(fakes).filter((name) => s.options.env?.[name] !== undefined), "Tomo hands these to a group's CLI").toEqual([]);
    s.send("[telegram] hi");
    await turn(api, s, [{ text: "hello" }]);
    expect(auth(api)).toEqual([{ authorization: `Bearer ${LOGIN}`, apiKey: undefined, fake: [] }]);
    expect([...elsewhere.requests, ...elsewhere.side, ...elsewhere.other]).toEqual([]);
  });

  it("the owner's API key (auth in config.json) still authenticates the owner's session, past an inherited CLAUDE_API_KEY and the rest", async () => {
    const api = await fakeApi();
    const elsewhere = await fakeApi();
    const fakes = fakeCredentialEnv(elsewhere.url, ["every"]);
    for (const [name, value] of Object.entries(fakes)) vi.stubEnv(name, value);
    const before = config.auth;
    config.auth = { method: "api-key", apiKey: "sk-ant-probe-owner-key", apiKeySource: "config", error: null };
    try {
      const s = openTomoSession(api, OWNER, {}, { inherit: [...Object.keys(fakes), "ANTHROPIC_API_KEY"] });
      s.send("hi");
      await turn(api, s, [{ text: "hello" }]);
    } finally {
      config.auth = before;
    }
    expect(auth(api)).toEqual([{ authorization: undefined, apiKey: "sk-ant-probe-owner-key", fake: [] }]);
    expect([...elsewhere.requests, ...elsewhere.side, ...elsewhere.other]).toEqual([]);
  });
});
