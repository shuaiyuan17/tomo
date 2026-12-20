import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Every writer of config.json other than the grants (tests/config-grants.test.ts),
// over a config.json that is a symlink (a Tomo home kept on another disk):
// the link survives and the file it names is rewritten; a link whose target
// is gone (the disk not mounted) is refused, never replaced by a plain file.

// Isolated by $HOME as in tests/config-lost-update.test.ts: stubbed before the
// module graph is built, and the file refuses to run unless every config
// path it got back is inside this temp tree.
const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-config-symlink-"));
vi.stubEnv("HOME", TEST_HOME);
vi.resetModules();
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { CONFIG_PATH, CONFIG_BACKUP_PATH } = await import("../src/config.js");
const { switchSessionModel } = await import("../src/agent/model-switch.js");
const { OwnerAdoption } = await import("../src/agent/owner-adoption.js");
const { InboundDispatcher } = await import("../src/agent/inbound-dispatcher.js");
const { loadConfig, saveConfig, CONFIG_PATH: CLI_CONFIG_PATH } = await import("../src/cli/config/shared.js");
const { writeInitConfig } = await import("../src/cli/init.js");
const { editMcpServers } = await import("../src/mcp/config-edit.js");

for (const path of [CONFIG_PATH, CONFIG_BACKUP_PATH, CLI_CONFIG_PATH]) {
  if (!path.startsWith(TEST_HOME + "/")) throw new Error(`refusing to run: ${path} is outside the temp HOME ${TEST_HOME}`);
}
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

type Saved = Record<string, unknown>;

interface Writer {
  name: string;
  /** What config.json holds before the write. */
  seed: Saved;
  write(): unknown;
  /** The write landed in the file the link names. */
  landed(saved: Saved): void;
}

type Dispatcher = InstanceType<typeof InboundDispatcher>;

const WRITERS: Writer[] = [
  {
    name: "model switch",
    seed: { model: "claude-sonnet-5-5" },
    write: () => switchSessionModel({ modelOverrides: new Map(), closeToResume: () => {} }, "dm:alex", "haiku"),
    landed: (saved) => expect(Object.keys(saved.sessionModelOverrides as Saved)).toEqual(["dm:alex"]),
  },
  {
    name: "owner adoption",
    seed: { model: "claude-sonnet-5-5", sessionModelOverrides: { "telegram:42": "claude-haiku-5-5" } },
    write: () => {
      const adoption = new OwnerAdoption({} as ConstructorParameters<typeof OwnerAdoption>[0], new Map());
      (adoption as unknown as { moveModelOverride(from: string, to: string): void }).moveModelOverride("telegram:42", "dm:alex");
    },
    landed: (saved) => expect(saved.sessionModelOverrides).toEqual({ "dm:alex": "claude-haiku-5-5" }),
  },
  {
    name: "group activation",
    seed: { model: "claude-sonnet-5-5" },
    write: () => InboundDispatcher.prototype.activateGroup.call(
      { deps: { router: { addToAllowlist: () => {} } } } as unknown as Dispatcher,
      { name: "telegram", send: async () => {} } as unknown as Parameters<Dispatcher["activateGroup"]>[0],
      "-100123",
    ),
    landed: (saved) => expect((saved.channels as Record<string, Saved>).telegram!.allowlist).toEqual(["-100123"]),
  },
  {
    name: "tomo config",
    seed: { model: "claude-sonnet-5-5" },
    write: () => { const cfg = loadConfig(); cfg.groupSecret = "tomo-abc"; saveConfig(cfg); },
    landed: (saved) => expect(saved.groupSecret).toBe("tomo-abc"),
  },
  {
    name: "tomo init",
    seed: { model: "claude-sonnet-5-5" },
    write: () => writeInitConfig(CONFIG_PATH, CONFIG_BACKUP_PATH, { model: "claude-sonnet-5-5" }, { model: "claude-sonnet-5-5", groupSecret: "tomo-init" }),
    landed: (saved) => expect(saved.groupSecret).toBe("tomo-init"),
  },
  {
    name: "MCP server edit",
    seed: { model: "claude-sonnet-5-5" },
    write: () => editMcpServers(CONFIG_PATH, CONFIG_BACKUP_PATH, { op: "add", servers: { echo: { command: "echo" } } }),
    landed: (saved) => expect(Object.keys(saved.mcpServers as Saved)).toEqual(["echo"]),
  },
];

/** The file the link names, on "another disk": inside the temp HOME too. */
const real = join(TEST_HOME, "elsewhere", "config.json");

function link(): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  mkdirSync(dirname(real), { recursive: true });
  symlinkSync(real, CONFIG_PATH);
}

afterEach(() => {
  for (const path of [CONFIG_PATH, CONFIG_BACKUP_PATH, real]) rmSync(path, { force: true });
});

describe("a config.json that is a symlink", () => {
  for (const writer of WRITERS) {
    describe(writer.name, () => {
      it("rewrites the file the link names and keeps the link", async () => {
        link();
        writeFileSync(real, JSON.stringify(writer.seed));
        await writer.write();
        expect(lstatSync(CONFIG_PATH).isSymbolicLink()).toBe(true);
        const saved = JSON.parse(readFileSync(real, "utf-8")) as Saved;
        expect(saved.model).toBe("claude-sonnet-5-5");
        writer.landed(saved);
      });

      it("refuses a link whose target is gone, leaving the link in place", async () => {
        link();
        try { await writer.write(); } catch { /* a refusal may throw */ }
        expect(lstatSync(CONFIG_PATH).isSymbolicLink()).toBe(true);
        expect(existsSync(real)).toBe(false);
      });
    });
  }
});
