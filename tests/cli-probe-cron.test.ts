import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { closeProbes, fakeApi, toolResults, type FakeMessagesApi, type ModelReply } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";

// The CLI's own scheduler (CronCreate, CronList, CronDelete) in sessions built
// by Tomo's options: docs/cli-contract.md, Findings. The tools are deferred:
// the model loads them with ToolSearch first, as here. What is asserted is
// today's behaviour; each `PINNED` value flips when Tomo closes the gap.

afterEach(closeProbes);
beforeEach(() => { config.web = { ...config.web, enabled: false }; });

const OWNER = "dm:owner";
const GROUP = "telegram:-100271";
const SECRET = "OWNER-SECRET-PROMPT-7f3a";
const tasksFile = () => join(config.workspaceDir, ".claude", "scheduled_tasks.json");
const LOAD: ModelReply = { calls: [{ name: "ToolSearch", input: { query: "select:CronCreate,CronList,CronDelete", max_results: 5 } }] };

/** One turn in `key`'s session: the cron tools loaded, then `calls`, one per model request; the result of each call. */
async function cronTurn(api: FakeMessagesApi, key: string, calls: Array<{ name: string; input: Record<string, unknown> }>): Promise<Array<{ text: string; isError: boolean }>> {
  const s = openTomoSession(api, key);
  s.send("[telegram] go");
  await api.answer(LOAD);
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

/** Today's behaviour, pinned: a fix flips one and its test says so. */
const PINNED = {
  /** The CLI's scheduler is offered to the owner's session, and a durable job lands in the workspace's .claude folder. */
  ownerDurableJobWritten: true,
  /** A group's own session can read the owner's durable job (CronList, and the file with Read). */
  groupReadsOwnersJob: true,
  /** A group's CronDelete removes the owner's job, rewriting a file inside .claude. */
  groupDeletesOwnersJob: true,
};

describe("the CLI's own scheduler", { timeout: 60_000 }, () => {
  it("a group's own session: CronCreate is refused (BARRED_TURN_TOOLS)", async () => {
    const api = await fakeApi();
    const [created] = await cronTurn(api, GROUP, [{ name: "CronCreate", input: { cron: "0 9 * * *", prompt: "GROUP-JOB", recurring: true, durable: true } }]);
    expect(created!.isError, created!.text).toBe(true);
    expect(created!.text).toContain("CronCreate is not available on this turn");
    expect(tasks()).toEqual([]);
  });

  it("the owner's durable job is written to <workspace>/.claude/scheduled_tasks.json; a group's own session lists it, reads the file, and deletes it", async () => {
    const api = await fakeApi();
    await cronTurn(api, OWNER, [{ name: "CronCreate", input: { cron: "0 9 * * *", prompt: SECRET, recurring: true, durable: true } }]);
    const written = tasks();
    expect(written.map((task) => task.prompt).includes(SECRET)).toBe(PINNED.ownerDurableJobWritten);
    const id = written[0]!.id;

    const [listed, read] = await cronTurn(api, GROUP, [
      { name: "CronList", input: {} },
      { name: "Read", input: { file_path: tasksFile() } },
    ]);
    expect(listed!.text.includes(SECRET) && read!.text.includes(SECRET), `${listed!.text}\n${read!.text}`).toBe(PINNED.groupReadsOwnersJob);

    const [deleted] = await cronTurn(api, GROUP, [{ name: "CronDelete", input: { id } }]);
    expect(deleted!.isError, deleted!.text).toBe(false);
    expect(!tasks().some((task) => task.id === id)).toBe(PINNED.groupDeletesOwnersJob);
  });
});
