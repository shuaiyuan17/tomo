import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The memory write ledger, the run record and the nightly check's findings
// hold private memory text (the lines every write removed and added,
// private/ included, and the findings that quote them). The boundary (§3, §9
// of the memory-loop design): they live in tomo.db under data/, which a
// group's turn cannot reach; nothing under src/web or web/ reads them; and
// the only models that read them are the nightly check's own isolated
// session and, once the loop acts (memory.verify.act, stage 3), the owner's
// own full-prompt DM turn through memory_check_list (memory/close.ts,
// mcp/memory-check-tools.ts; tests/memory-close*.test.ts hold that it
// answers no group, mixed, shared-variant or task turn, and that nudges,
// notes and the log carry counts only). No group or task
// session's prompt or tools are built from them. The web's Memory page sees
// the loop only through memory/public-marks.ts: line numbers in text it already
// returns, times, kinds of turn, lenses and statuses, over public files only;
// never the tables' text, never private/ (tests/memory-public-marks.test.ts).
// This file states that
// boundary so a change that crosses it has to change a test that says why
// it exists.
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
const NAMES_TABLE = /\b(?:FROM|INTO|UPDATE|TABLE|JOIN|INDEX \w+ ON)\s+memory_(?:writes|runs|checks|rechecks|file_versions|outside_scan)\b/i;
/** The modules reading or writing them, the check's input, report and session included. */
const LEDGER_MODULES = "ledger|runs|status|checks|close|verify|verify-input|verify-report|verify-prompt|verify-session|verify-wiring|outside|recheck";
/** Source that imports one of them. */
const IMPORTS_LEDGER = new RegExp(`from\\s+["'][./]*(?:memory\\/)?(${LEDGER_MODULES})\\.js["']`);
const IMPORTS_LEDGER_FROM_OUTSIDE = new RegExp(`(?:from\\s+|import\\(\\s*)["'][^"']*memory\\/(${LEDGER_MODULES})\\.js["']`);

describe("the memory ledger's privacy boundary", () => {
  it("only the ledger's own modules and the schema query its tables", () => {
    const naming = files("src").filter((f) => NAMES_TABLE.test(readFileSync(join(REPO, f), "utf8")));
    expect(naming.sort()).toEqual([
      "src/db/schema.ts",
      "src/memory/checks.ts",
      "src/memory/close.ts",
      "src/memory/ledger.ts",
      "src/memory/outside.ts",
      "src/memory/public-marks.ts",
      "src/memory/recheck.ts",
      "src/memory/runs.ts",
      "src/memory/status.ts",
      "src/memory/verify-input.ts",
      "src/memory/verify.ts",
    ]);
  });

  it("only the daemon's writers and the CLI status import the ledger modules: nothing under src/web, web/ or the prompt builder", () => {
    const importing = files("src").filter((f) => {
      const text = readFileSync(join(REPO, f), "utf8");
      return IMPORTS_LEDGER_FROM_OUTSIDE.test(text) || (f.startsWith("src/memory/") && IMPORTS_LEDGER.test(text));
    });
    expect(importing.sort()).toEqual([
      "src/agent/agent-parts.ts",
      "src/agent/maintenance.ts",
      "src/cli/memory-verify.ts",
      "src/cli/memory.ts",
      "src/cli/start.ts",
      "src/lcm/runner.ts",
      "src/mcp/internal-server.ts",
      "src/mcp/memory-check-tools.ts",
      "src/mcp/verify-tools.ts",
      "src/memory/checks.ts",
      "src/memory/close.ts",
      "src/memory/missed-pass.ts",
      "src/memory/outside.ts",
      "src/memory/recheck.ts",
      "src/memory/status.ts",
      "src/memory/store.ts",
      "src/memory/verify-input.ts",
      "src/memory/verify-prompt.ts",
      "src/memory/verify-report.ts",
      "src/memory/verify-wiring.ts",
      "src/memory/verify.ts",
    ]);
    // (A route, `/api/v1/memory/checks` or the page's `"/memory/checks"`, is not a module: it is served from public-marks.)
    for (const f of [...files("src/web"), ...files("web"), ...files("src/workspace")]) {
      const text = readFileSync(join(REPO, f), "utf8");
      expect(/\bmemory_(?:writes|runs|checks|rechecks|file_versions|outside_scan)\b/.test(text) || new RegExp(`(?<!(?:api/v1|["'])/)memory/(${LEDGER_MODULES})(\\.js)?["']`).test(text), f).toBe(false);
    }
  });

  it("the web reaches the loop's tables only through memory/public-marks.ts, which reads no text it could pass on", () => {
    const users = files("src").filter((f) => /(?:from\s+|import\(\s*)["'][^"']*memory\/public-marks\.js["']/.test(readFileSync(join(REPO, f), "utf8")));
    expect(users.sort()).toEqual(["src/web/data.ts", "src/web/memory-view.ts"]);
    const source = readFileSync(join(REPO, "src/memory/public-marks.ts"), "utf8");
    // It selects the text only a match needs (what a write added, the lines a finding quotes), never why or what was removed.
    for (const sql of source.match(/SELECT[\s\S]*?FROM \w+/g) ?? []) expect(sql).not.toMatch(/\b(?:reason|evidence|resolution|removed|kept|write_ids|\*)\b|\*/);
    // And no ledger module: public-marks is not a way to them.
    expect(IMPORTS_LEDGER.test(source) || IMPORTS_LEDGER_FROM_OUTSIDE.test(source)).toBe(false);
  });

  it("what the check imports from mcp/internal-server.ts is nothing: its tools are built apart, never on a live session's server", () => {
    // The check's tool set (mcp/verify-tools.ts) is built only by the check
    // itself; no live session (DM, group, task) is handed it.
    const users = files("src").filter((f) => /from\s+["'][^"']*verify-tools\.js["']/.test(readFileSync(join(REPO, f), "utf8")));
    expect(users.sort()).toEqual(["src/memory/verify-wiring.ts", "src/memory/verify.ts"]);
    // memory_checks is read by the CLI's owner-only commands and status, the
    // owner DM's memory_check_list and memory_check_resolve and the loop (memory/close.ts), never by the web process.
    const checksReaders = files("src").filter((f) => /from\s+["'][^"']*memory\/checks\.js["']/.test(readFileSync(join(REPO, f), "utf8")));
    expect(checksReaders.sort()).toEqual(["src/agent/agent-parts.ts", "src/agent/maintenance.ts", "src/cli/memory.ts", "src/mcp/memory-check-tools.ts"]);
    // The loop (memory/close.ts) serves the rollup runner (a count), the
    // owner DM's tools (the only finding text) and the daemon's urgent note (a count).
    const closeUsers = files("src").filter((f) => /(?:from\s+|import\(\s*)["'][^"']*memory\/close\.js["']/.test(readFileSync(join(REPO, f), "utf8")));
    expect(closeUsers.sort()).toEqual(["src/cli/start.ts", "src/lcm/runner.ts", "src/mcp/internal-server.ts", "src/mcp/memory-check-tools.ts"]);
  });

  it("memory_checks is a table of tomo.db, like the ledger: the same closure holds for it", async () => {
    const { TOMO_DB_MIGRATIONS } = await import("../src/db/schema.js");
    const created: string[] = [];
    for (const m of TOMO_DB_MIGRATIONS) m.up({ exec: (sql: string) => { created.push(...[...sql.matchAll(/CREATE TABLE (\w+)/g)].map((x) => x[1])); } } as never);
    expect(created).toContain("memory_checks");
    // Not dumpable by `tomo db dump` either, like memory_writes.
    const { DUMPABLE_TABLES } = await import("../src/db/schema.js");
    expect(Object.keys(DUMPABLE_TABLES)).not.toContain("memory_checks");
    expect(Object.keys(DUMPABLE_TABLES)).not.toContain("memory_writes");
  });

  it("stage 4's tables (the re-check's state, the outside-edit snapshot) are tomo.db's too: not dumpable, read only by the loop's modules", async () => {
    const { TOMO_DB_MIGRATIONS, DUMPABLE_TABLES } = await import("../src/db/schema.js");
    const created: string[] = [];
    for (const m of TOMO_DB_MIGRATIONS) m.up({ exec: (sql: string) => { created.push(...[...sql.matchAll(/CREATE TABLE (\w+)/g)].map((x) => x[1])); } } as never);
    for (const t of ["memory_rechecks", "memory_file_versions", "memory_outside_scan"]) {
      expect(created).toContain(t);
      expect(Object.keys(DUMPABLE_TABLES)).not.toContain(t);
    }
    // The re-check (it puts whole files in a prompt) and the outside-edit scan
    // are run by the nightly check only; status and the CLI's dry run read
    // their counts. Nothing that builds a live session's prompt or tools.
    const importers = (mod: string) => files("src").filter((f) => new RegExp(`(?:from\\s+|import\\(\\s*)["'][^"']*/${mod}\\.js["']`).test(readFileSync(join(REPO, f), "utf8"))).sort();
    expect(importers("recheck")).toEqual(["src/cli/memory-verify.ts", "src/mcp/verify-tools.ts", "src/memory/status.ts", "src/memory/verify.ts"]);
    expect(importers("outside")).toEqual(["src/cli/memory-verify.ts", "src/memory/recheck.ts", "src/memory/status.ts", "src/memory/verify.ts"]);
    // report_rechecks is built beside report_checks, on the check's own server: no live session gets it.
    const builders = files("src").filter((f) => /buildRecheckTools\(/.test(readFileSync(join(REPO, f), "utf8"))).sort();
    expect(builders).toEqual(["src/mcp/verify-tools.ts", "src/memory/verify.ts"]);
  });

  it("the database and the missed-writes file are under data/, closed to a group's turn", () => {
    const ctx = { cwd: `${tree.home}/workspace`, dataDirs: harnessDataDirs() };
    for (const path of [`${tree.home}/data/tomo.db`, `${tree.home}/data/tomo.db-wal`, memoryLedgerMissedPath(tree.home)]) {
      expect(isHarnessDataAccess("Read", { file_path: path }, ctx), path).toBe(true);
    }
  });
});
