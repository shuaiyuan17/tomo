import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync, lstatSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { beforeShelfCalls, ShelfOriginWatch, shelfOriginHooks, watchShelfOrigins } from "../src/agent/shelf-origins.js";
import { withShelfWatch } from "../src/agent/sdk-options.js";
import { identityOf, originFinder, readShelfOrigins, writeShelfOrigins } from "../src/shelf/origins.js";
import { readShelf } from "../src/shelf/files.js";
import { restoreShelfFile, trashShelfFile } from "../src/shelf/trash.js";
import { SpaceStore } from "../src/spaces/store.js";
import { WatchBus } from "../src/watch/bus.js";
import { webSessionId } from "../src/web/owner.js";
import { WebData } from "../src/web/data.js";

let workspace: string;
let watch: ShelfOriginWatch;
const at = (path: string) => join(workspace, "shelf", path);
/** The conversation on record for the file at `path`: a project's id, `main`, or none. */
const madeIn = (path: string) => {
  const origin = originFinder(readShelfOrigins(workspace).origins)(identityOf(lstatSync(at(path))));
  return origin && (origin.space ?? "main");
};
let calls = 0;
const start = async (key: string, command = "node make.mjs shelf") => {
  const callId = `call-${++calls}`;
  await watch.begin(key, { callId, name: "Bash", input: { command }, background: false, kind: "shell", command });
  return callId;
};
const run = async (key: string, act: () => void, command?: string) => { const id = await start(key, command); act(); await watch.end(id); };
const put = (path: string, text = path) => writeFileSync(at(path), text);

beforeEach(() => {
  workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "shelf-origins-")));
  mkdirSync(at("Trip"), { recursive: true });
  watch = new ShelfOriginWatch({ workspaceDir: workspace, parentOf: (id) => ({ s1: "space:c1", s2: "dm:owner", s3: "telegram:-100", s4: "space:c1" })[id] });
});
afterEach(() => { rmSync(workspace, { recursive: true, force: true }); });

describe("whose a new Shelf file is", () => {
  it("records the conversation whose call made it, a task as the one that started it", async () => {
    await run("space:c1", () => put("a.md"));
    await run("task:s1", () => put("Trip/b.md"));
    await run("dm:owner", () => put("c.md"));
    await run("task:s2", () => put("d.md"));
    await run("task:s3", () => put("group.md"));
    expect(["a.md", "Trip/b.md", "c.md", "d.md", "group.md"].map(madeIn)).toEqual(["c1", "c1", "main", "main", undefined]);
  });

  it("does not guess while two conversations work at once, but one project's own tasks are one", async () => {
    const other = await start("space:c2", "npm test");
    await run("space:c1", () => put("mixed.md"));
    await watch.end(other);
    const task = await start("task:s1");
    await run("task:s4", () => put("same.md"));
    await watch.end(task);
    expect([madeIn("mixed.md"), madeIn("same.md")]).toEqual([undefined, "c1"]);
  });

  it("takes the Write tool's word that it created a file, whoever else works", async () => {
    const other = await start("space:c2");
    await watch.begin("space:c1", { callId: "w", name: "Write", input: { file_path: at("note.md") }, background: false, kind: "write", path: at("note.md") });
    put("note.md");
    await watch.end("w", { created: at("note.md") });
    await watch.end(other);
    expect(madeIn("note.md")).toBe("c1");
  });

  it("counts a shell left in the background until it is gone from the live tasks", async () => {
    await watch.end(await start("space:c2"), { task: "b1" });
    await run("space:c1", () => put("during.md"));
    watch.onEvent({ type: "tasks", ts: 0, sessionKey: "space:c2", tasks: [] });
    await run("space:c1", () => put("after.md"));
    expect([madeIn("during.md"), madeIn("after.md")]).toEqual([undefined, "c1"]);
  });

  it("counts what a monitor or a skill runs: a monitor until its task is gone, or, when it named none, until no task is left", async () => {
    const hooks = shelfOriginHooks("space:c2");
    const other = shelfOriginHooks("space:c1");
    const began = async (of: typeof hooks, id: string, tool: string, input: unknown) => { await of.PreToolUse[0]!.hooks[0]!({ tool_name: tool, tool_input: input, tool_use_id: id } as never); };
    const ended = async (of: typeof hooks, id: string, tool: string, response: unknown) => { await of.PostToolUse[0]!.hooks[0]!({ tool_name: tool, tool_use_id: id, tool_response: response } as never); };
    const made = async (path: string) => {
      await began(other, path, "Bash", { command: "node make.mjs shelf" });
      put(path);
      await ended(other, path, "Bash", {});
      return madeIn(path);
    };
    const bus = new WatchBus();
    const stop = watchShelfOrigins(bus, { workspaceDir: workspace, parentOf: () => undefined });
    const live = (...ids: string[]) => bus.publish({ type: "tasks", sessionKey: "space:c2", tasks: ids.map((taskId) => ({ taskId, taskType: "local_bash" })) } as never);

    await began(hooks, "m", "Monitor", { command: "./watch.sh" });
    expect(await made("call.md")).toBeUndefined();
    await ended(hooks, "m", "Monitor", { taskId: "t1", timeoutMs: 1000 });
    live("t1", "t2");
    expect(await made("runs.md")).toBeUndefined();
    live("t2");
    expect(await made("over.md")).toBe("c1");

    await began(hooks, "n", "Monitor", { command: "./watch.sh" });
    await ended(hooks, "n", "Monitor", {});
    live("t2");
    expect(await made("unnamed.md")).toBeUndefined();
    live();
    expect(await made("none-left.md")).toBe("c1");

    await began(hooks, "s", "Skill", { skill: "report" });
    expect(await made("skill.md")).toBeUndefined();
    await ended(hooks, "s", "Skill", {});
    stop();
  });

  it("does not record a file no call names, nor one that appears with nobody at work", async () => {
    await run("space:c1", () => put("stray.md"), "ls /");
    put("dropped.md");
    await run("space:c1", () => {});
    expect([madeIn("stray.md"), madeIn("dropped.md")]).toEqual([undefined, undefined]);
  });

  it("keeps the first maker when another conversation writes the file again, in place or as a new file under the name", async () => {
    await run("space:c1", () => put("a.md"));
    await run("dm:owner", () => put("a.md", "changed"));
    expect(madeIn("a.md")).toBe("c1");
    await run("dm:owner", () => { put("tmp.md", "again"); renameSync(at("tmp.md"), at("a.md")); });
    expect(madeIn("a.md")).toBe("c1");
  });

  it("follows a file moved, and one deleted and put back; another file under its old name is not it", async () => {
    await run("space:c1", () => put("a.md"));
    mkdirSync(at(".trash"));
    renameSync(at("a.md"), at(".trash/a.md"));
    await run("dm:owner", () => put("a.md", "another"));
    expect(madeIn("a.md")).toBe("main");
    renameSync(at("a.md"), at("other.md"));
    renameSync(at(".trash/a.md"), at("Trip/back.md"));
    await run("space:c2", () => {});
    expect([madeIn("Trip/back.md"), madeIn("other.md")]).toEqual(["c1", "main"]);
    // Under the names they have now: a record of a name no longer there is the first to be dropped.
    expect(readShelfOrigins(workspace).origins.map((origin) => origin.path).sort()).toEqual(["Trip/back.md", "other.md"]);
  });

  it("does not make a mover the maker of a file it did not make", async () => {
    put("old.md");
    await run("space:c1", () => renameSync(at("old.md"), at("Trip/old.md")));
    expect(madeIn("Trip/old.md")).toBeUndefined();
    await run("space:c1", () => copyFileSync(at("Trip/old.md"), at("copy.md")));
    expect(madeIn("copy.md")).toBe("c1");
  });

  it("sets a damaged record file aside and goes on", async () => {
    put(".origins.json", "{nope");
    await run("space:c1", () => put("a.md"));
    expect(madeIn("a.md")).toBe("c1");
    expect(readdirSync(at("")).some((name) => name.startsWith(".origins.json.damaged-"))).toBe(true);
    expect(existsSync(at(".origins.json"))).toBe(true);
  });
});

describe("the record file", () => {
  it("one that cannot be read is not written over", async () => {
    put(".origins.json", "kept");
    chmodSync(at(".origins.json"), 0o000);
    await run("space:c1", () => put("a.md"));
    chmodSync(at(".origins.json"), 0o600);
    expect(readFileSync(at(".origins.json"), "utf8")).toBe("kept");
  });

  it("keeps the good entries of one with bad ones among them", () => {
    const good = { path: "a.md", ino: 1, birth: 2, at: 3, space: "c1" };
    put(".origins.json", JSON.stringify({ v: 1, files: [{ ...good, space: "../c1" }, { ...good, path: "../x" }, null, { ...good, ino: "1" }, good] }));
    expect(readShelfOrigins(workspace).origins).toEqual([good]);
  });

  it("holds 2,000 at most: those of files no longer there go first", () => {
    const record = (n: number) => ({ path: `f${n}.md`, ino: n, birth: 1, at: n });
    const all = Array.from({ length: 2_001 }, (_, n) => record(n));
    expect(writeShelfOrigins(workspace, all, "none", new Set(all.filter((one) => one.path !== "f7.md").map((one) => one.path)))).toBe(true);
    const kept = readShelfOrigins(workspace).origins;
    expect(kept).toHaveLength(2_000);
    expect(kept.some((one) => one.path === "f7.md")).toBe(false);
  });
});

describe("where the page sends a question about a file", () => {
  let home: string;
  let spaces: SpaceStore;
  const project = (title: string) => spaces.create(title, undefined, "", true).id;
  const to = async () => {
    const owner = { name: "owner", telegram: ["1"], imessage: [] };
    const data = new WebData({ sessionsDir: join(home, "sessions"), sdkSessionsDir: join(home, "sdk"), owner, workspaceDir: workspace, tomoHome: home });
    const { items, folders } = await data.shelf();
    return Object.fromEntries([...items, ...folders.flatMap((folder) => folder.items)].map((item) => [item.name, item.madeIn]));
  };
  const session = (id: string) => webSessionId(`space:${id}`);
  beforeEach(() => { home = realpathSync.native(mkdtempSync(join(tmpdir(), "shelf-origins-home-"))); spaces = new SpaceStore(home); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("is the project it was made in; none for the owner's own, one unrecorded, and a project since deleted", async () => {
    const garden = project("Garden");
    project("Kitchen");
    await run(`space:${garden}`, () => put("beds.md"));
    await run("dm:owner", () => put("mine.md"));
    put("old.md");
    expect(await to()).toEqual({ "beds.md": session(garden), "mine.md": undefined, "old.md": undefined });
    spaces.remove(garden);
    expect((await to())["beds.md"]).toBeUndefined();
  });

  it("follows a file through the Shelf's own delete and Undo", async () => {
    const garden = project("Garden");
    await run(`space:${garden}`, () => put("Trip/beds.md"));
    const deleted = trashShelfFile(workspace, "Trip/beds.md", (await readShelf(workspace)).folders[0]!.items[0]!.updatedAt);
    if (!("trashed" in deleted)) throw new Error("not deleted");
    await run("dm:owner", () => put("other.md"));
    expect(await restoreShelfFile(workspace, deleted.trashed.id)).toMatchObject({ path: "Trip/beds.md" });
    expect((await to())["beds.md"]).toBe(session(garden));
  });

  it("without a record is the one project its folder is named exactly after", async () => {
    const trip = project("Trip");
    put("Trip/a.md");
    mkdirSync(at("trip notes")); put("trip notes/b.md");
    expect(await to()).toEqual({ "a.md": session(trip), "b.md": undefined });
    await run("dm:owner", () => put("Trip/mine.md"));
    expect((await to())["mine.md"]).toBeUndefined();
    project("Trip");
    expect((await to())["a.md"]).toBeUndefined();
  });

  it("is the owner's own when the record file is damaged, and the Shelf lists as ever", async () => {
    await run(`space:${project("Garden")}`, () => put("beds.md"));
    put(".origins.json", "[1,");
    expect(await to()).toEqual({ "beds.md": undefined });
  });
});

describe("the hooks that watch the calls", () => {
  let bus: WatchBus;
  let stop: () => void;
  type Hook = (input: Record<string, unknown>) => Promise<unknown>;
  const hook = (key: string, event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure") => shelfOriginHooks(key)[event][0]!.hooks[0] as unknown as Hook;
  beforeEach(() => { bus = new WatchBus(); stop = watchShelfOrigins(bus, { workspaceDir: workspace, parentOf: () => undefined }); });
  afterEach(() => { stop(); });

  it("follow a call from before to after, a command left in the background until it is gone", async () => {
    const input = { tool_name: "Bash", tool_use_id: "b", tool_input: { command: "node make.mjs shelf" } };
    await hook("space:c1", "PreToolUse")(input);
    put("a.md");
    await hook("space:c1", "PostToolUse")({ ...input, tool_response: { backgroundTaskId: "t1" } });
    const other = { ...input, tool_use_id: "o" };
    await hook("space:c2", "PreToolUse")(other);
    put("b.md");
    await hook("space:c2", "PostToolUseFailure")(other);
    expect([madeIn("a.md"), madeIn("b.md")]).toEqual(["c1", undefined]);
  });

  it("know a file by the folder its shell stands in, and by the Write tool's own word", async () => {
    const shell = { tool_name: "Bash", tool_use_id: "s", tool_input: { command: "./make" } };
    await hook("space:c1", "PreToolUse")(shell);
    put("Trip/a.md");
    await hook("space:c1", "PostToolUse")({ ...shell, cwd: at("Trip"), tool_response: {} });
    const write = { tool_name: "Write", tool_use_id: "w", tool_input: { file_path: at("n.md") } };
    await hook("space:c2", "PreToolUse")(shell);
    await hook("space:c1", "PreToolUse")(write);
    put("n.md");
    await hook("space:c1", "PostToolUse")({ ...write, tool_response: { type: "create", filePath: at("n.md") } });
    expect([madeIn("Trip/a.md"), madeIn("n.md")]).toEqual(["c1", "c1"]);
  });

  it("refuse and change nothing, are no gate, and leave the private-memory gate last", async () => {
    rmSync(workspace, { recursive: true, force: true });
    writeFileSync(workspace, "not a folder");
    for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const) expect(await hook("dm:owner", event)({ tool_name: "Bash", tool_use_id: "x", tool_input: null })).toEqual({});
    const gate = { onFailure: "block", hooks: [] };
    const merged = withShelfWatch("dm:owner", { hooks: { PreToolUse: [gate] } }).hooks!;
    expect(merged.PreToolUse).toHaveLength(2);
    expect(merged.PreToolUse![1]).toBe(gate);
    // A failure of it must let the call through.
    expect(merged.PreToolUse![0]).not.toHaveProperty("onFailure");
  });

  it("on a runtime that reports no call's end, the turn's end is", async () => {
    await beforeShelfCalls("space:c1", [{ name: "shell", input: { command: "make shelf" }, background: false, kind: "shell", command: "make shelf" }]);
    put("a.md");
    bus.publish({ type: "turn.end", sessionKey: "space:c1" } as never);
    await vi.waitFor(() => expect(madeIn("a.md")).toBe("c1"));
  });
});
