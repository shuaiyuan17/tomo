/**
 * How the daemon wires agent CLI tasks (backend `acp`): the backend over the
 * task table and the task bridge, and where a new task may work.
 */
import { lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { SubsessionRecord } from "../subsessions/types.js";
import { scratchIdentity } from "./scratch.js";
import { acpAgentKind, config, type AcpConfig } from "../../config.js";
import { grantProblem, removeAntigravityHome } from "./antigravity.js";
import { buildAcpSubsessionPrompt } from "../subsessions/prompt.js";
import type { SubsessionService } from "../subsessions/service.js";
import type { SubsessionStore } from "../subsessions/store.js";
import { getCurrentVersion } from "../../version.js";
import { AcpBackend } from "./backend.js";
import type { TaskBridgeHost } from "./task-bridge-server.js";

export function createAcpBackend(store: SubsessionStore, subsessions: () => SubsessionService | undefined, bridges: TaskBridgeHost): AcpBackend {
  const getRecord = (id: string) => { try { return store.get(id); } catch { return undefined; } };
  return new AcpBackend({
    agents: () => config.acp.agents,
    getRecord,
    updateAcp: (id, patch) => store.update(id, (r) => { if (r.acp) patch(r.acp); })?.acp,
    // A harness line (not the task's own progress: it does not count against the no-progress pause).
    noteUpdate: (id, text) => { store.update(id, (r) => { (r.updates ??= []).push({ at: Date.now(), text }); }); },
    noteToolUse: (key) => subsessions()?.noteToolUse(key),
    openBridge: (key) => bridges.openFor(key),
    systemPrompt: (readOnly) => buildAcpSubsessionPrompt({
      readOnly,
      agentName: config.agentName ?? "Tomo",
      ownerName: config.owner?.displayName ?? config.owner?.name ?? "the owner",
    }),
    dataDir: join(config.tomoHome, "data"),
    clientVersion: getCurrentVersion(),
    promptIdleMs: config.liveSessionTimeoutMs,
  });
}

/**
 * Where a new acp task on `agent` works (SubsessionServiceDeps.acpPlace).
 * A given `cwd` must be an existing directory whose real path is inside the
 * real path of one of `acp.roots`; none given, the task's own scratch
 * directory under the workspace's tmp/tasks/ (the id is appended at spawn).
 * `readOnly`: the task only reads its directory; Antigravity's always do.
 */
export function acpPlace(acp: Pick<AcpConfig, "agents" | "roots">, workspaceDir: string, agent: string, cwd?: string, readOnly?: boolean): { ok: true; agent: string; cwd: string; scratch?: boolean; readOnly?: boolean } | { ok: false; error: string } {
  const name = agent.trim().toLowerCase();
  if (!Object.hasOwn(acp.agents, name)) {
    const known = Object.keys(acp.agents);
    return { ok: false, error: `No agent "${agent}" in acp.agents${known.length ? ` (configured: ${known.join(", ")})` : ""}.` };
  }
  const kind = acpAgentKind(name, acp.agents[name]!);
  if (readOnly && !kind) return { ok: false, error: `Tomo knows no read-only mode for the agent "${name}".` };
  if (readOnly === false && kind === "antigravity") return { ok: false, error: "Antigravity runs only read-only tasks: leave read_only out, or use another agent for work that changes files." };
  const only = readOnly || kind === "antigravity" ? { readOnly: true } : {};
  if (cwd === undefined || !cwd.trim()) return { ok: true, agent: name, cwd: join(workspaceDir, "tmp", "tasks"), scratch: true, ...only };
  let real: string;
  try {
    real = realpathSync(cwd.trim());
    if (!statSync(real).isDirectory()) return { ok: false, error: `${cwd} is not a directory.` };
  } catch {
    return { ok: false, error: `${cwd} does not exist.` };
  }
  const inside = acp.roots.some((root) => {
    let r: string;
    try { r = realpathSync(root); } catch { return false; }
    return real === r || real.startsWith(r.endsWith(sep) ? r : r + sep);
  });
  // Tomo's own scratch directories are not a place to work in: one is deleted with its task.
  let scratchRoot: string | undefined;
  try { scratchRoot = realpathSync(join(workspaceDir, "tmp", "tasks")); } catch { scratchRoot = undefined; }
  if (scratchRoot && (real === scratchRoot || real.startsWith(scratchRoot + sep))) {
    return { ok: false, error: `${cwd} is inside Tomo's task scratch directories, which are deleted with their tasks. Choose a directory of your own.` };
  }
  if (!inside) {
    return { ok: false, error: acp.roots.length
      ? `${cwd} is not inside acp.roots (${acp.roots.join(", ")}).`
      : "acp.roots is empty, so an agent CLI task works only in its own scratch directory: leave cwd out." };
  }
  const problem = kind === "antigravity" ? grantProblem(real) : undefined;
  if (problem) return { ok: false, error: `${problem}.` };
  return { ok: true, agent: name, cwd: real, ...only };
}

/** acpPlace against the live config. */
export function acpPlaceNow(agent: string, cwd?: string, readOnly?: boolean): ReturnType<typeof acpPlace> {
  return acpPlace(config.acp, config.workspaceDir, agent, cwd, readOnly);
}

/** How removing a scratch directory went: `skipped`, not one Tomo made for this task (never touched). */
export type ScratchRemoval = "removed" | "absent" | "skipped";

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * Delete an ended acp task's own scratch directory (SubsessionServiceDeps.acpRemoveScratch).
 * Only the directory Tomo made for it: the record must say `scratch`, and
 * `scratchMade` must be the identity of the directory there now (Tomo created
 * that very directory; one put in its place later is not it), its cwd
 * must be exactly `<workspace>/tmp/tasks/<id>`, and that path must resolve to
 * itself under the workspace's real path (no link at it or at any directory
 * between the workspace and it). A cwd the owner gave is never touched.
 * Missing already: `absent`. Any other error throws (the sweep tries again).
 */
export function removeAcpScratch(workspaceDir: string, record: Pick<SubsessionRecord, "id" | "backend" | "acp">): ScratchRemoval {
  if (record.backend !== "acp" || record.acp?.scratch !== true || !record.acp.scratchMade) return "skipped";
  const expected = join(workspaceDir, "tmp", "tasks", record.id);
  if (record.acp.cwd !== expected) return "skipped";
  let real: string;
  try {
    const stat = lstatSync(expected);
    // Not a directory (a link), or not the one Tomo made (replaced since).
    if (!stat.isDirectory() || scratchIdentity(stat) !== record.acp.scratchMade) return "skipped";
    real = realpathSync(expected);
  } catch (err) {
    if (isMissing(err)) return "absent";
    throw err;
  }
  if (real !== join(realpathSync(workspaceDir), "tmp", "tasks", record.id)) return "skipped";
  // Deleted by its resolved path. A process that swaps a directory on that
  // path for a link between this check and the delete could still redirect
  // it; Node has no fd-relative delete to close that, and such a process runs
  // as the owner and can delete what it likes anyway. What this guards
  // against is a link already there.
  rmSync(real, { recursive: true, force: true });
  return "removed";
}

/** removeAcpScratch, and the directory Tomo made for the task's agent (throws when either fails: the sweep tries again). */
export function removeAcpTaskDirs(workspaceDir: string, dataDir: string, record: Pick<SubsessionRecord, "id" | "backend" | "acp">): ScratchRemoval {
  const home = record.backend === "acp" && record.acp?.home ? removeAntigravityHome(dataDir, record.id) : "absent";
  const scratch = removeAcpScratch(workspaceDir, record);
  return home === "removed" ? "removed" : scratch;
}

/** removeAcpTaskDirs against the live config. */
export function removeAcpScratchNow(record: Pick<SubsessionRecord, "id" | "backend" | "acp">): ScratchRemoval {
  return removeAcpTaskDirs(config.workspaceDir, join(config.tomoHome, "data"), record);
}
