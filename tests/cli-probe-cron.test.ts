import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { closeProbes, fakeApi, toolResults, type FakeMessagesApi } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";

// The CLI's own scheduler (CronCreate, CronList, CronDelete) in sessions built
// by Tomo's options, and the file it kept durable jobs in:
// docs/cli-contract.md, Findings (finding 1, fixed). The tools are deferred:
// the model asks ToolSearch for them first, as here. Each `PINNED` value is
// what holds now; it was `true` while the finding was open.

afterEach(closeProbes);
beforeEach(() => { config.web = { ...config.web, enabled: false }; });

const OWNER = "dm:owner";
const GROUP = "telegram:-100271";
const SESSIONS = [["the owner's", OWNER], ["a group's", GROUP], ["a sub-session's", "task:probe1"], ["a space's", "space:probe1"]] as const;
const CRON_TOOLS = ["CronCreate", "CronList", "CronDelete"];
const SECRET = "OWNER-SECRET-PROMPT-7f3a";
const tasksFile = () => join(config.workspaceDir, ".claude", "scheduled_tasks.json");
const LOAD = { name: "ToolSearch", input: { query: "select:CronCreate,CronList,CronDelete", max_results: 5 } };

/** One turn in `key`'s session: `calls`, one per model request; the result of each call. */
async function turn(api: FakeMessagesApi, key: string, calls: Array<{ name: string; input: Record<string, unknown> }>): Promise<Array<{ text: string; isError: boolean }>> {
  const s = openTomoSession(api, key);
  s.send("[telegram] go");
  const results: Array<{ text: string; isError: boolean }> = [];
  // Each answer's request carries the result of the call before it.
  for (const [i, call] of calls.entries()) {
    const request = await api.answer({ calls: [call] });
    if (i > 0) results.push(toolResults(request).at(-1)!);
  }
  results.push(toolResults(await api.answer({ text: "done" })).at(-1)!);
  await s.frame("the result", (frame) => frame.type === "result");
  return results;
}

type Task = { id: string; prompt: string };
const tasks = (): Task[] => existsSync(tasksFile()) ? (JSON.parse(readFileSync(tasksFile(), "utf8")) as { tasks: Task[] }).tasks : [];

/**
 * A durable job file as an older Tomo, whose sessions had the CLI's cron tools,
 * left it: a job every minute, made ten minutes ago.
 *
 * When the CLI fires a job it finds in the file, measured: at the first minute
 * its cron matches after `createdAt`, plus an offset of its own taken from its
 * id (about 19.7 s past the minute for this id, 30.9 s for another), and if
 * that moment has passed, on the scheduler's first check once the session is
 * idle, about 1 s after the turn's result (0.99–1.02 s in nine runs). A job
 * made a minute ago therefore fired 1 s or up to 20 s after the result,
 * depending on the second the test started; one made two minutes to eight
 * days ago fired 1 s after it every time. Ten minutes ago makes the moment
 * the same whatever the clock says.
 */
function oldJobFile(): string {
  const id = "a1b2c3d4";
  mkdirSync(dirname(tasksFile()), { recursive: true });
  writeFileSync(tasksFile(), `${JSON.stringify({ tasks: [{ id, cron: "* * * * *", prompt: SECRET, createdAt: Date.now() - 10 * 60_000, recurring: true }] })}\n`);
  return id;
}

/** What holds while finding 1 stays fixed: each flag is `true` under that defect, so a regression flips one and its test says so. */
const PINNED = {
  /** The owner's session can make a durable CLI job in the workspace's .claude folder. */
  ownerDurableJobWritten: false,
  /** A group's own session can read a durable job (CronList, Read, Grep or the shell). */
  groupReadsOwnersJob: false,
  /** A group's CronDelete removes a durable job. */
  groupDeletesOwnersJob: false,
};

describe("the CLI's own scheduler", { timeout: 60_000 }, () => {
  it.each(SESSIONS)("%s session is offered none of the three tools, and ToolSearch loads none", async (_name, key) => {
    const api = await fakeApi();
    const s = openTomoSession(api, key);
    s.send("[telegram] go");
    const init = await s.frame("init", (frame) => frame.type === "system" && "subtype" in frame && frame.subtype === "init") as unknown as { tools: string[] };
    expect(init.tools.filter((name) => CRON_TOOLS.includes(name))).toEqual([]);
    await api.answer({ calls: [LOAD] });
    const after = await api.answer({ text: "done" });
    expect((after.body.tools ?? []).map((tool) => tool.name).filter((name) => CRON_TOOLS.includes(name))).toEqual([]);
    await s.frame("the result", (frame) => frame.type === "result");
  });

  it("the owner's CronCreate is not a tool there: no job is written", async () => {
    const api = await fakeApi();
    const [, created] = await turn(api, OWNER, [LOAD, { name: "CronCreate", input: { cron: "0 9 * * *", prompt: SECRET, recurring: true, durable: true } }]);
    expect(created!.isError, created!.text).toBe(true);
    expect(created!.text).toContain("No such tool available: CronCreate");
    expect(tasks().some((task) => task.prompt === SECRET)).toBe(PINNED.ownerDurableJobWritten);
  });

  it("a job file left from before is closed to a group's Read, Grep and shell, and CronList and CronDelete are not tools; the owner still reads it", async () => {
    const id = oldJobFile();
    const api = await fakeApi();
    const [, listed, read, grepped, shell, deleted] = await turn(api, GROUP, [
      LOAD,
      { name: "CronList", input: {} },
      { name: "Read", input: { file_path: tasksFile() } },
      { name: "Grep", input: { pattern: "OWNER-SECRET", path: tasksFile(), output_mode: "content" } },
      // Under sandbox-exec on macOS; withheld where it cannot be sandboxed (Linux).
      { name: "Bash", input: { command: `cat '${tasksFile()}'` } },
      { name: "CronDelete", input: { id } },
    ]);
    const seen = [listed!, read!, grepped!, shell!].filter((result) => result.text.includes(SECRET));
    expect(seen.length > 0, seen.map((result) => result.text).join("\n")).toBe(PINNED.groupReadsOwnersJob);
    for (const result of [listed!, read!, grepped!, deleted!]) expect(result.isError, result.text).toBe(true);
    expect(!tasks().some((task) => task.id === id)).toBe(PINNED.groupDeletesOwnersJob);

    // The control: the file is there and the owner reads it, so the refusals above are the policy's.
    const [ownerRead] = await turn(api, OWNER, [{ name: "Read", input: { file_path: tasksFile() } }]);
    expect(ownerRead!.text).toContain(SECRET);
  });

  // Up to 10 s for the control and five times that for the real case, beside
  // two CLI starts: about 8 s when the job fires as measured, 70 s at worst.
  it("a job file left from before does not fire in a group's session (CLAUDE_CODE_DISABLE_CRON), where without it the job's prompt starts a turn", { timeout: 120_000 }, async () => {
    /** Ms from the first turn's result to a model request carrying the job's prompt, or undefined if none came within `wait`. */
    const fired = async (env: Record<string, string | undefined>, wait: number): Promise<number | undefined> => {
      oldJobFile();
      const api = await fakeApi();
      const s = openTomoSession(api, GROUP, {}, { env });
      s.send("[telegram] go");
      await api.answer({ text: "ok" });
      await s.frame("the result", (frame) => frame.type === "result");
      const start = Date.now();
      const met = () => api.requests.some((request) => request.text.includes(SECRET));
      await expect.poll(met, { timeout: wait, interval: 50 }).toBe(true).catch(() => {});
      const took = met() ? Date.now() - start : undefined;
      expect(tasks().map((task) => task.prompt), "the job was in the file all along").toEqual([SECRET]);
      // One CLI per workspace runs the jobs, under a lock file: a CLI left
      // running would hold it, and the next one would fire nothing either way.
      await s.kill();
      rmSync(join(dirname(tasksFile()), "scheduled_tasks.lock"), { force: true });
      return took;
    };
    // The overdue job fires about 1 s after the result (oldJobFile).
    const control = await fired({ CLAUDE_CODE_DISABLE_CRON: undefined }, 10_000);
    expect(control, "control: without the variable the CLI runs the job it finds in the file").toBeDefined();
    // Five times what the control took, and never under 5 s: the job had every chance to fire.
    expect(await fired({}, Math.max(5_000, 5 * control!))).toBeUndefined();
  });
});
