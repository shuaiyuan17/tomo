import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The real config is never loaded. With globalFreshTail off the fresh tail
// covers only today's rollup, so the past 9/8 period is compacted in full.
vi.mock("../src/config.js", () => ({
  config: { lcm: { dailyFreshTail: 1, globalFreshTail: false } },
}));
// A drain that fails after the publish, on request: the real one never does on a healthy disk.
const drain = vi.hoisted(() => ({ fails: false }));
vi.mock("../src/lcm/transcript-io.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lcm/transcript-io.js")>();
  return {
    ...real,
    drainOldInodeAfterRename: (args: Parameters<typeof real.drainOldInodeAfterRename>[0]) => {
      const result = real.drainOldInodeAfterRename(args);
      return drain.fails ? { ...result, drainIncomplete: true } : result;
    },
  };
});
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { buildLcmTools } from "../src/mcp/lcm-tools.js";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { getCompactTriggerPath } from "../src/lcm/compact.js";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";

interface ToolHandle {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  }>;
}

function mkEvent(type: "user" | "assistant", parentUuid: string | null, ts: string, text: string) {
  return {
    type,
    uuid: randomUUID(),
    parentUuid,
    timestamp: ts,
    isSidechain: false,
    message: { role: type, content: [{ type: "text", text }] },
  };
}

describe("lcm tools", () => {
  let root: string;
  let sdkSessionsDir: string;
  let sessionsDir: string;
  let sessionId: string;

  beforeEach(() => {
    // The rewrite is checked with the SDK's loader before it is published, so
    // the session lives where the SDK resolves the workspace to (realpath: on
    // macOS tmpdir() is a /var symlink) and has a session id it accepts.
    root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-test-lcm-tool-")));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "home", ".claude"));
    sdkSessionsDir = sdkSessionsDirForWorkspace(join(root, "workspace"), join(root, "home"));
    sessionsDir = join(root, "sessions");
    mkdirSync(sdkSessionsDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    sessionId = randomUUID();
    // Two exchanges on 9/8 and one on 9/9: the 9/8 ones are the period rolled
    // up, the 9/9 one lies outside it and must survive.
    const events: unknown[] = [];
    let parent: string | null = null;
    for (const [ts, text] of [
      // Rollup periods are local calendar days: UTC literals would put the 9/8
      // events on 9/9 on a UTC+8 host, leaving the requested period empty.
      [new Date(2026, 8, 8, 9, 0).toISOString(), "morning"],
      [new Date(2026, 8, 8, 9, 1).toISOString(), "reply one"],
      [new Date(2026, 8, 8, 17, 0).toISOString(), "evening"],
      [new Date(2026, 8, 8, 17, 1).toISOString(), "reply two"],
      [new Date(2026, 8, 9, 9, 0).toISOString(), "next day"],
      [new Date(2026, 8, 9, 9, 1).toISOString(), "reply three"],
    ] as const) {
      const ev = mkEvent(text.startsWith("reply") ? "assistant" : "user", parent, ts, text);
      events.push(ev);
      parent = ev.uuid;
    }
    const path = getSdkSessionPath(sessionId, sdkSessionsDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  let reserveCalls: string[] = [];
  let finished: unknown[] = [];
  let untriggered: unknown[] = [];
  let rolledDays: string[] = [];
  beforeEach(() => { reserveCalls = []; finished = []; untriggered = []; rolledDays = []; drain.fails = false; });

  function tool(opts: { noSessionId?: boolean; backgroundTasks?: number; workspaceDir?: string; name?: string; dayNoteThrows?: boolean } = {}): ToolHandle {
    const tools = buildLcmTools({
      sdkSessionIdFor: () => (opts.noSessionId ? undefined : sessionId),
      sdkSessionsDir,
      workspaceDir: opts.workspaceDir ?? join(root, "workspace"),
      sessionsDir,
      sessionKey: "telegram:-100",
      reserveCompact: (sid) => {
        reserveCalls.push(sid);
        return (opts.backgroundTasks ?? 0) > 0
          ? { ok: false, key: "telegram:-100", reason: "background-tasks", state: { activeBackgroundTasks: opts.backgroundTasks!, awaitingTaskReport: false } }
          : { ok: true, key: "telegram:-100", reservationId: "r-1" };
      },
      finishCompact: (r, u) => { finished.push(r); if (u) untriggered.push(u); },
      dailyRolledUp: (day) => { rolledDays.push(day); if (opts.dayNoteThrows) throw new Error("no database"); },
    }) as unknown as ToolHandle[];
    const name = opts.name ?? "lcm_rollup";
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`${name} not registered`);
    return found;
  }

  it("reports the day a daily block was written for, once it is written; a failure there does not fail the rollup", async () => {
    // Refused: nothing written, nothing reported.
    await tool({ backgroundTasks: 2 }).handler({ level: "daily", period: "2026-09-08", summary: "9/8." }, {});
    expect(rolledDays).toEqual([]);
    const res = await tool({ dayNoteThrows: true }).handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {});
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ status: "ok", blockTag: "daily 2026-09-08" });
    expect(rolledDays).toEqual(["2026-09-08"]);
  });

  it("writes the block, archives the period, and leaves the reload trigger — like the CLI", async () => {
    const res = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {});
    expect(res.content[0]!.text, res.content[0]!.text).not.toContain('"error"');
    const body = JSON.parse(res.content[0]!.text);
    expect(body.status).toBe("ok");
    expect(body.blockTag).toBe("daily 2026-09-08");
    expect(body.eventsRemoved).toBe(4);

    const lines = readFileSync(getSdkSessionPath(sessionId, sdkSessionsDir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const block = lines.find((l) => l.isCompactSummary);
    expect(block?.blockTag).toBe("daily 2026-09-08");
    expect(JSON.stringify(block?.message)).toContain("9/8: two exchanges.");
    // The 9/9 exchange is untouched.
    expect(lines.some((l) => JSON.stringify(l.message).includes("reply three"))).toBe(true);
    // Same trigger file the CLI writes: the live session reloads on the same path.
    expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(true);
    // The archive holds the originals.
    expect(existsSync(join(sessionsDir, `_archive_${sessionId}.jsonl`))).toBe(true);
  });

  it("a published block whose drain failed says so in its result", async () => {
    drain.fails = true;
    const body = JSON.parse((await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {})).content[0]!.text);
    expect(body).toMatchObject({ status: "ok", drainIncomplete: true, warning: expect.stringContaining("may be missing") });
  });

  it("a published block whose trigger cannot be written is reported to the daemon, which reloads the session without it", async () => {
    // A directory where the trigger file goes: the append fails after the publish.
    mkdirSync(getCompactTriggerPath(sessionId, sdkSessionsDir), { recursive: true });
    const res = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {});
    expect(JSON.parse(res.content[0]!.text).status).toBe("ok");
    expect(finished).toEqual([{ ok: true, key: "telegram:-100", reservationId: "r-1" }]);
    expect(untriggered).toEqual([{ sdkSessionId: sessionId, kind: "compact" }]);
  });

  it("reports a refused chain check as an error and leaves the session untouched", async () => {
    const path = getSdkSessionPath(sessionId, sdkSessionsDir);
    const original = readFileSync(path, "utf8");
    // A workspace the SDK does not resolve to this session: the check cannot run, so nothing is published.
    const res = await tool({ workspaceDir: join(root, "elsewhere") })
      .handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {});
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ status: "error", error: expect.stringMatching(/Chain check unavailable/) });
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(false);
    expect(finished).toHaveLength(1);
  });

  it("reports an error instead of throwing when the period has no events", async () => {
    const res = await tool().handler({ level: "daily", period: "2026-01-01", summary: "nothing" }, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("No events found for daily 2026-01-01");
    expect(res.content[0]!.text).toContain("Period format: YYYY-MM-DD (defaults to today, local time).");
    const refusal = async (level: string, period: string) => (await tool().handler({ level, period, summary: "nothing" }, {})).content[0]!.text;
    expect(await refusal("weekly", "2026-W02")).toContain("YYYY-Www, ISO week (defaults to the last completed week)");
    expect(await refusal("monthly", "2026-01")).toContain("YYYY-MM (defaults to the last completed month)");
    expect(await refusal("yearly", "2020")).toContain("YYYY (defaults to the last completed year)");
  });

  it("says how long the summary is against its budget, and warns only over it", async () => {
    const roll = async (period: string, summary: string) => JSON.parse((await tool().handler({ level: "daily", period, summary }, {})).content[0]!.text);
    const over = await roll("2026-09-08", "a".repeat(8_000));
    expect(over).toMatchObject({ summaryTokens: 2_000, summaryBudget: 1_500,
      warning: "summary is ~2000 tokens (budget 1500 for daily); if the period genuinely has irreducible texture this is fine, otherwise compress harder next time" });
    expect(await roll("2026-09-08", "a".repeat(400))).toMatchObject({ status: "ok", summaryTokens: 100, summaryBudget: 1_500 });
    expect(await roll("2026-09-08", "a".repeat(400))).not.toHaveProperty("warning");
  });

  it("defers while background tasks run: nothing rewritten, no reload trigger, a readable reason", async () => {
    const path = getSdkSessionPath(sessionId, sdkSessionsDir);
    const before = readFileSync(path, "utf8");
    const res = await tool({ backgroundTasks: 2 }).handler({ level: "daily", period: "2026-09-08", summary: "9/8." }, {});
    const body = JSON.parse(res.content[0]!.text);
    expect(body.status).toBe("deferred");
    expect(body.activeBackgroundTasks).toBe(2);
    expect(body.error).toContain("2 background tasks are still running");
    expect(body.error).toContain("retry after they finish");
    // The session file is untouched and no reload is armed — the reload is
    // what would kill the running tasks.
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(false);
    expect(existsSync(join(sessionsDir, `_archive_${sessionId}.jsonl`))).toBe(false);
    // A refusal holds nothing to finish.
    expect(finished).toHaveLength(0);
  });

  it("approves through the daemon gate and finishes the approval after the rewrite", async () => {
    const res = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: two exchanges." }, {});
    expect(JSON.parse(res.content[0]!.text).status).toBe("ok");
    expect(reserveCalls).toEqual([sessionId]);
    expect(finished).toEqual([{ ok: true, key: "telegram:-100", reservationId: "r-1" }]);
  });

  it("finishes the approval when the rewrite does not happen, so the session is not left locked", async () => {
    const res = await tool().handler({ level: "daily", period: "2026-01-01", summary: "nothing" }, {});
    expect(res.isError).toBe(true);
    expect(finished).toHaveLength(1);
    expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(false);
  });

  it("both are always loaded, so a nudge turn needs no schema lookup", () => {
    for (const name of ["lcm_rollup", "lcm_prune"]) expect(tool({ name })).toMatchObject({ alwaysLoad: true });
  });

  describe("lcm_prune", () => {
    const path = () => getSdkSessionPath(sessionId, sdkSessionsDir);
    const bulky = "x".repeat(5_000);
    beforeEach(() => {
      const use = { ...mkEvent("assistant", null, new Date().toISOString(), ""), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } };
      const result = { ...mkEvent("user", use.uuid, new Date().toISOString(), ""), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: bulky }] } };
      writeFileSync(path(), readFileSync(path(), "utf8") + [use, result].map((e) => JSON.stringify(e)).join("\n") + "\n");
    });
    const run = async (args: Record<string, unknown> = {}, opts: Parameters<typeof tool>[0] = {}) =>
      JSON.parse((await tool({ ...opts, name: "lcm_prune" }).handler(args, {})).content[0]!.text);

    it("stubs out bulky results, keeps the conversation, and leaves the reload trigger", async () => {
      expect(await run()).toMatchObject({ status: "ok", pruned: 1, charsRemoved: 5_000 });
      const after = readFileSync(path(), "utf8");
      expect(after).not.toContain(bulky);
      expect(after).toContain("reply three");
      expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(true);
      expect(reserveCalls).toEqual([sessionId]);
      expect(finished).toHaveLength(1);
    });

    it("archives the record it stubs, as it was, to the session's archive; a dry run archives nothing", async () => {
      const archive = join(sessionsDir, `_archive_${sessionId}.jsonl`);
      await run({ dry_run: true });
      expect(existsSync(archive)).toBe(false);
      await run();
      const lines = readFileSync(archive, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { _archived?: boolean; message: { content: Array<{ content?: string }> } });
      expect(lines).toHaveLength(1);
      expect(lines[0]!._archived).toBe(true);
      expect(lines[0]!.message.content[0]!.content).toBe(bulky);
    });

    it("a published prune whose drain failed says so in its result", async () => {
      drain.fails = true;
      expect(await run()).toMatchObject({ status: "ok", pruned: 1, drainIncomplete: true, warning: expect.stringContaining("may be missing") });
    });

    it("a published prune whose trigger cannot be written is reported to the daemon", async () => {
      mkdirSync(getCompactTriggerPath(sessionId, sdkSessionsDir), { recursive: true });
      expect(await run()).toMatchObject({ status: "ok", pruned: 1 });
      expect(readFileSync(path(), "utf8")).not.toContain(bulky);
      expect(untriggered).toEqual([{ sdkSessionId: sessionId, kind: "prune" }]);
    });

    it.each([
      ["defers while background tasks run", {}, { backgroundTasks: 1 }, { status: "deferred", activeBackgroundTasks: 1 }],
      ["a dry run only reports, whatever is running", { dry_run: true }, { backgroundTasks: 1 }, { status: "ok", dryRun: true, pruned: 1 }],
      ["leaves other tools' results alone", { tools: ["Bash"] }, {}, { status: "ok", pruned: 0 }],
    ])("%s: nothing is rewritten", async (_what, args, opts, expected) => {
      const before = readFileSync(path(), "utf8");
      expect(await run(args, opts)).toMatchObject(expected);
      expect(readFileSync(path(), "utf8")).toBe(before);
      expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(false);
    });
  });

  const archiveLines = () => {
    const file = join(sessionsDir, `_archive_${sessionId}.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };

  it("a first rollup supersedes nothing: no superseded record, no replaced field", async () => {
    const res = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: first take." }, {});
    const body = JSON.parse(res.content[0]!.text);
    expect(body.status).toBe("ok");
    expect(body.replaced).toBeUndefined();
    expect(archiveLines().some((l) => l._superseded)).toBe(false);
  });

  it("rerunning the same day archives the replaced summary as superseded and reports it", async () => {
    const first = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: first take." }, {});
    expect(JSON.parse(first.content[0]!.text).status).toBe("ok");
    const oldBlock = readFileSync(getSdkSessionPath(sessionId, sdkSessionsDir), "utf8").trim().split("\n")
      .map((l) => JSON.parse(l)).find((l) => l.isCompactSummary);
    const oldText: string = oldBlock.message.content;

    const res = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: second take." }, {});
    const body = JSON.parse(res.content[0]!.text);
    expect(body.status, res.content[0]!.text).toBe("ok");
    expect(body.replaced).toEqual([{ blockTag: "daily 2026-09-08", length: oldText.length }]);

    const superseded = archiveLines().filter((l) => l._superseded);
    expect(superseded).toHaveLength(1);
    expect(superseded[0]).toMatchObject({
      _superseded: true,
      blockTag: "daily 2026-09-08",
      supersededUuid: oldBlock.uuid,
      summary: oldText,
    });
    expect(superseded[0].summary).toContain("9/8: first take.");
    expect(Date.parse(superseded[0]._archivedAt)).not.toBeNaN();
  });

  it("a rerun refused by the chain check writes nothing to the archive", async () => {
    const first = await tool().handler({ level: "daily", period: "2026-09-08", summary: "9/8: first take." }, {});
    expect(JSON.parse(first.content[0]!.text).status).toBe("ok");
    const archive = join(sessionsDir, `_archive_${sessionId}.jsonl`);
    const archiveBefore = readFileSync(archive, "utf8");

    const res = await tool({ workspaceDir: join(root, "elsewhere") })
      .handler({ level: "daily", period: "2026-09-08", summary: "9/8: second take." }, {});
    expect(res.isError).toBe(true);
    expect(readFileSync(archive, "utf8")).toBe(archiveBefore);
  });

  it("refuses when the session has no SDK session id yet", async () => {
    const res = await tool({ noSessionId: true }).handler({ level: "daily", summary: "x" }, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("no SDK session id");
  });
});
