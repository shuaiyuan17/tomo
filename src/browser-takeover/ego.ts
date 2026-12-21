/**
 * Reaching ego lite: its CLI is the only way in (no debugging port), and a
 * script piped to `ego-browser nodejs` runs in ego's own Node runtime with its
 * task-space API as globals.
 */
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { inheritedEnv } from "../child-env.js";
import type { TabLookup } from "./service.js";

/** The CLI on PATH, else where ego's installer links it (a launchd PATH often lacks ~/.local/bin). */
export function findEgoBrowser(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dirs = [...(env.PATH ?? "").split(delimiter).filter(Boolean), ...(env.HOME ? [join(env.HOME, ".local", "bin")] : [])];
  for (const dir of dirs) {
    const candidate = join(dir, "ego-browser");
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Next. */ }
  }
  return undefined;
}

/** Space names as ego takes them; the empty name is the owner's own windows, never a takeover's. */
export const SPACE_NAME_RE = /^[^\0\n]{1,100}$/;
export const TAB_LABEL_RE = /^p\d{1,4}$/;

/**
 * Prints one JSON line: the tab's address and identity (space id, target id),
 * or why it cannot be used. Only agent-owned spaces qualify, and only a name
 * that one space holds (names can repeat).
 */
function lookupScript(space: string, tab: string): string {
  return `const NAME = ${JSON.stringify(space)}, TAB = ${JSON.stringify(tab)};
const entries = (await listTaskSpaces()).filter((s) => s.name === NAME);
const entry = entries[0];
let out;
if (!entry) out = { error: "no_space" };
else if (entries.length > 1) out = { error: "ambiguous" };
else if (entry.ownership !== "agent") out = { error: "not_agent", ownership: String(entry.ownership) };
else {
  const task = await useTaskSpace(NAME);
  const tabs = await task.tabs();
  const found = tabs.find((t) => t.label === TAB);
  out = found ? { url: String(found.url ?? ""), targetId: String(found.targetId ?? ""), spaceId: String(entry.id ?? "") } : { error: "no_tab", tabs: tabs.map((t) => t.label).filter(Boolean) };
}
console.log("TAKEOVER_LOOKUP " + JSON.stringify(out));`;
}

/** Parse the lookup's output into what the tool tells the agent. */
function parseLookup(stdout: string, space: string, tab: string): TabLookup {
  const line = stdout.split("\n").find((l) => l.startsWith("TAKEOVER_LOOKUP "));
  if (!line) return { ok: false, reason: "Could not read the task space from ego-browser. Check that ego is running, then try again." };
  let value: { url?: unknown; targetId?: unknown; spaceId?: unknown; error?: unknown; ownership?: unknown; tabs?: unknown };
  try { value = JSON.parse(line.slice("TAKEOVER_LOOKUP ".length)) as typeof value; } catch { return { ok: false, reason: "Could not read the task space from ego-browser." }; }
  if (typeof value.url === "string" && typeof value.targetId === "string" && value.targetId && typeof value.spaceId === "string" && value.spaceId) {
    return { ok: true, url: value.url, targetId: value.targetId, spaceId: value.spaceId };
  }
  if (value.error === "ambiguous") return { ok: false, reason: `More than one task space is named "${space}", so the tab cannot be told apart. Use a space with a name of its own.` };
  if (value.error === "no_space") return { ok: false, reason: `There is no task space named "${space}". Use the exact name you created it with.` };
  if (value.error === "not_agent") {
    return { ok: false, reason: `The task space "${space}" is not under your control (ownership: ${String(value.ownership)}). A takeover is only for a space you are operating; claim it first (claimTaskSpace / takeOverTaskSpace), or ask the owner in words.` };
  }
  if (value.error === "no_tab") {
    const tabs = Array.isArray(value.tabs) ? value.tabs.join(", ") : "";
    return { ok: false, reason: `The task space "${space}" has no tab ${tab}${tabs ? ` (its tabs: ${tabs})` : ""}.` };
  }
  return { ok: false, reason: "Could not read the task space from ego-browser." };
}

/** Finds the tab in ego: a short script, bounded, its output read for one marker line. */
export function egoLookup(options: { binary?: () => string | undefined; timeoutMs?: number } = {}): (space: string, tab: string) => Promise<TabLookup> {
  return (space, tab) => new Promise((resolve) => {
    const binary = (options.binary ?? findEgoBrowser)();
    if (!binary) { resolve({ ok: false, reason: "ego-browser is not installed here, so there is no browser to take over." }); return; }
    // The script's console output comes back on stderr.
    const child = execFile(binary, ["nodejs"], { timeout: options.timeoutMs ?? 20_000, maxBuffer: 256 * 1024, killSignal: "SIGKILL", env: inheritedEnv() }, (error, stdout, stderr) => {
      const out = `${String(stdout)}\n${String(stderr)}`;
      if (error && !out.includes("TAKEOVER_LOOKUP ")) { resolve({ ok: false, reason: "ego-browser did not answer. Check that ego is running, then try again." }); return; }
      resolve(parseLookup(out, space, tab));
    });
    child.stdin?.end(lookupScript(space, tab));
  });
}

/**
 * How many `ego-browser` commands are running now (an agent's script, a
 * task's): a takeover does not start over one unless the owner says so.
 * Counted from the process table; 0 when it cannot be read.
 */
export function egoCommandsRunning(options: { ps?: string } = {}): Promise<number> {
  return new Promise((resolve) => {
    execFile(options.ps ?? "/bin/ps", ["-A", "-o", "comm="], { timeout: 5_000, maxBuffer: 4 * 1024 * 1024, env: inheritedEnv() }, (error, stdout) => {
      if (error) { resolve(0); return; }
      resolve(String(stdout).split("\n").filter((line) => basename(line.trim()) === "ego-browser").length);
    });
  });
}
