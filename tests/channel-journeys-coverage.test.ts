import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { JOURNEYS, JOURNEY_CHANNELS } = await import("./helpers/channel-journeys.js");

const ROOT = join(import.meta.dirname, "..");
const DOC = readFileSync(join(ROOT, "docs/channel-journeys.md"), "utf8");

type Cell = (typeof JOURNEYS)[number][(typeof JOURNEY_CHANNELS)[number]];

/** How the doc's table must word a cell: covered here, by a browser file, not covered, or not applicable. */
function docWord(cell: Cell): string {
  if (typeof cell === "function") return "covered";
  if ("e2e" in cell) return `\`${cell.e2e.replace(/^tests\/e2e\//, "")}\``;
  if ("notCovered" in cell) return "not covered";
  return "n/a";
}

/** The doc's journey table: id → its three cells, as written. */
function docRows(): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of DOC.split("\n")) {
    const m = /^\| `([a-z0-9-]+)` \|(.*)\|\s*$/.exec(line);
    if (m) rows.set(m[1]!, m[2]!.split("|").slice(0, 3).map((c) => c.trim()));
  }
  return rows;
}

describe("channel journeys coverage (docs/channel-journeys.md)", () => {
  it("every journey has an id of its own and a decision for every channel", () => {
    expect(new Set(JOURNEYS.map((j) => j.id)).size).toBe(JOURNEYS.length);
    for (const j of JOURNEYS) {
      for (const channel of JOURNEY_CHANNELS) {
        const cell = j[channel] as Cell | undefined;
        expect(cell, `${j.id} has no ${channel} cell`).toBeDefined();
        if (typeof cell === "function") {
          expect(channel, `${j.id}: web journeys are browser tests, never run here`).not.toBe("web");
          continue;
        }
        const reason = "notApplicable" in cell! ? cell.notApplicable : "notCovered" in cell! ? cell.notCovered : undefined;
        if (reason !== undefined) expect(reason.trim().length, `${j.id}/${channel}: say why`).toBeGreaterThan(10);
      }
    }
  });

  it("each web cell that names a browser test names a file and a test that exist", () => {
    for (const j of JOURNEYS) {
      if (!("e2e" in j.web)) continue;
      const path = join(ROOT, j.web.e2e);
      expect(existsSync(path), `${j.id}: ${j.web.e2e}`).toBe(true);
      // Titles as written in the source, where a quote inside one is escaped.
      if (j.web.test) expect(readFileSync(path, "utf8").replace(/\\"/g, "\""), `${j.id}: test "${j.web.test}"`).toContain(j.web.test);
    }
  });

  it("the doc's table has one row per journey, saying what the code says", () => {
    const rows = docRows();
    const ids = new Set(JOURNEYS.map((j) => j.id));
    expect(JOURNEYS.filter((j) => !rows.has(j.id)).map((j) => j.id), "journeys with no row in the doc's table").toEqual([]);
    expect([...rows.keys()].filter((id) => !ids.has(id)), "doc rows naming no journey").toEqual([]);
    for (const j of JOURNEYS) {
      const cells = rows.get(j.id)!;
      JOURNEY_CHANNELS.forEach((channel, i) => {
        expect(cells[i]!.startsWith(docWord(j[channel])), `${j.id}/${channel}: the doc says "${cells[i]}"`).toBe(true);
      });
    }
  });

  it("each channel's test file runs every journey that channel covers", () => {
    for (const channel of ["telegram", "imessage"] as const) {
      const file = readFileSync(join(ROOT, `tests/channel-journeys-${channel}.test.ts`), "utf8");
      expect(file).toContain(`const CHANNEL = "${channel}";`);
      expect(file).toMatch(/for \(const j of JOURNEYS\)/);
    }
  });
});
