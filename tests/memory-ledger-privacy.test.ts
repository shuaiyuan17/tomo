import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The memory write ledger and the run record hold private memory text (the
// lines every write removed and added, private/ included). The boundary
// (§3, §9 of the memory-loop design): they live in tomo.db under data/, which
// a group's turn cannot reach; nothing under src/web or web/ reads them; and
// no prompt is built from them. This file states that boundary so a change
// that crosses it has to change a test that says why it exists.
const tree = vi.hoisted(() => ({ home: "/made-up-tomo-ledger/.tomo" }));
vi.mock("../src/config.js", () => ({
  config: { tomoHome: tree.home, sessionsDir: `${tree.home}/data/sessions`, dbPath: `${tree.home}/data/tomo.db`, workspaceDir: `${tree.home}/workspace` },
}));
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { harnessDataDirs, isHarnessDataAccess } = await import("../src/agent/private-memory-guard.js");
const { memoryLedgerMissedPath } = await import("../src/memory/ledger.js");

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = (dir: string): string[] => (readdirSync(join(REPO, dir), { recursive: true }) as string[])
  .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f))
  .map((f) => join(dir, f).split("\\").join("/"));

/** Source that queries a ledger table (SQL naming it; a comment may mention one). */
const NAMES_TABLE = /\b(?:FROM|INTO|UPDATE|TABLE|JOIN|INDEX \w+ ON)\s+memory_(?:writes|runs)\b/i;
/** Source that imports the modules reading or writing them. */
const IMPORTS_LEDGER = /from\s+["'][./]*(?:memory\/)?(ledger|runs|status)\.js["']/;

describe("the memory ledger's privacy boundary", () => {
  it("only the ledger's own modules and the schema query its tables", () => {
    const naming = files("src").filter((f) => NAMES_TABLE.test(readFileSync(join(REPO, f), "utf8")));
    expect(naming.sort()).toEqual(["src/db/schema.ts", "src/memory/ledger.ts", "src/memory/runs.ts", "src/memory/status.ts"]);
  });

  it("only the daemon's writers and the CLI status import the ledger modules: nothing under src/web, web/ or the prompt builder", () => {
    const importing = files("src").filter((f) => {
      const text = readFileSync(join(REPO, f), "utf8");
      return /from\s+["'][^"']*memory\/(ledger|runs|status)\.js["']/.test(text) || (f.startsWith("src/memory/") && IMPORTS_LEDGER.test(text));
    });
    expect(importing.sort()).toEqual([
      "src/agent.ts",
      "src/cli/memory.ts",
      "src/lcm/runner.ts",
      "src/mcp/internal-server.ts",
      "src/memory/status.ts",
      "src/memory/store.ts",
    ]);
    for (const f of [...files("src/web"), ...files("web"), ...files("src/workspace")]) {
      const text = readFileSync(join(REPO, f), "utf8");
      expect(/\bmemory_(?:writes|runs)\b/.test(text) || /memory\/(ledger|runs|status)(\.js)?["']/.test(text), f).toBe(false);
    }
  });

  it("the database and the missed-writes file are under data/, closed to a group's turn", () => {
    const ctx = { cwd: `${tree.home}/workspace`, dataDirs: harnessDataDirs() };
    for (const path of [`${tree.home}/data/tomo.db`, `${tree.home}/data/tomo.db-wal`, memoryLedgerMissedPath(tree.home)]) {
      expect(isHarnessDataAccess("Read", { file_path: path }, ctx), path).toBe(true);
    }
  });
});
