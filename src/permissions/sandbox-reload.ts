import { readFileSync, statSync } from "node:fs";
import type { GroupSandboxConfig } from "../agent/group-fs-policy.js";
import { ownerPolicyGroups, parseGroupPolicies, withoutFromDisk, type GroupPolicies, type GroupPoliciesParse } from "../config-group-policies.js";
import { configuredPrograms, placesFor, type PlacesConfig } from "./policy-places.js";
import { groupShellAllowlistSchema, groupSandboxSchema } from "../config-group-sandbox.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";

interface ConfigRead { text: string; file: Record<string, unknown> }

/** What the owner is told. `refused`: the new `groupPolicies` is not in force. `restart`: it is, but for who is the owner's equal. */
export type PolicyReloadNotice = { kind: "refused"; problems: string[] } | { kind: "restart"; groups: string[] };

/**
 * Follows `groupPolicies`, `groupSandbox` and `groupShellAllowlist` in
 * config.json while Tomo runs, from the group's next tool call.
 * `groupFullAccess` shapes a session's prompt and tools when built, so it
 * stays a restart setting. A file that cannot be read or used keeps what is in
 * force; the settings change together or not at all, and an unusable
 * `groupPolicies` is told to the owner (it may have meant to close something).
 */
export class GroupSandboxReload {
  /** The file as last read. Unset at first: it may have changed since the start read it. */
  private seen: string | undefined;

  constructor(
    private readonly configPath: string,
    private readonly live: {
      groupSandbox: GroupSandboxConfig; groupShellAllowlist: string[]; groupPolicies?: GroupPolicies; groupFullAccess?: string[];
      groupPolicyStart?: { withheld: readonly unknown[]; raw: string | undefined };
      programPaths?: string[];
    } & PlacesConfig,
    private readonly notify: (notice: PolicyReloadNotice) => void = () => {},
  ) {
    this.ownersByPolicy = new Set(ownerPolicyGroups(live.groupPolicies ?? {}));
    this.startedWith = live.programPaths ?? [];
  }

  /** The groups whose policy made them the owner's equal, at the start or in any file since: whose change is worth telling. */
  private readonly ownersByPolicy: Set<string>;
  /** What this run was started to run: still running, whatever the file says now. */
  private readonly startedWith: readonly string[];

  /** Told to the owner when group policies are in play, whatever is at fault: nothing of the edit is in force. */
  private refused(problems: string[], text = ""): void {
    this.wrong = problems;
    if (text.includes('"groupPolicies"') || Object.keys(this.live.groupPolicies ?? {}).length > 0) this.tell({ kind: "refused", problems });
  }

  /** Why the file as it is now cannot be used; empty: it is in force (as of the last {@link refresh}). */
  get problems(): readonly string[] { return this.wrong; }
  private wrong: readonly string[] = [];

  /** The last thing the owner was told, so the same state of the file is told once. */
  private told = "";

  private tell(notice: PolicyReloadNotice): void {
    const text = JSON.stringify(notice);
    if (text === this.told) return;
    this.told = text;
    this.notify(notice);
  }

  /** Cheap when nothing changed (one stat): called on every guarded tool call. */
  refresh(): void {
    const stamp = this.stamp();
    if (stamp === undefined || stamp === this.seen) return;
    this.seen = stamp;
    const read = this.readOrRefuse();
    if (!read) return;
    const { text, file } = read;
    // Only a setting that is not there is a default; an explicit null is a mistake, and changes nothing.
    const sandbox = groupSandboxSchema.safeParse(file.groupSandbox === undefined ? {} : file.groupSandbox);
    const allowlist = groupShellAllowlistSchema.safeParse(file.groupShellAllowlist === undefined ? [] : file.groupShellAllowlist);
    if (!sandbox.success || !allowlist.success) {
      const issues = [...(sandbox.error?.issues ?? []).map((i) => `groupSandbox ${i.path.join(".")}: ${i.message}`),
        ...(allowlist.error?.issues ?? []).map((i) => `groupShellAllowlist ${i.path.join(".")}: ${i.message}`)];
      this.refused(issues, text);
      log.warn({ issues },
        "config.json changed but its groupSandbox or groupShellAllowlist is not valid; the settings in force stay");
      return;
    }
    const programPaths = [...new Set([...this.startedWith, ...configuredPrograms(file, process.env, undefined, this.live.workspaceDir)])];
    const policies = this.policiesIn(file, programPaths);
    if (!policies.ok) {
      log.warn({ issues: policies.problems }, "config.json changed but its groupPolicies cannot be used; the settings in force stay");
      this.wrong = policies.problems.map((p) => `groupPolicies${p}`);
      this.tell({ kind: "refused", problems: [...this.wrong] });
      return;
    }
    this.wrong = [];
    this.live.programPaths = programPaths;
    const same = JSON.stringify([sandbox.data, allowlist.data, policies.policies])
      === JSON.stringify([this.live.groupSandbox, this.live.groupShellAllowlist, this.live.groupPolicies ?? {}]);
    this.live.groupSandbox = sandbox.data;
    this.live.groupShellAllowlist = allowlist.data;
    this.live.groupPolicies = policies.policies;
    this.tellOwnerMoves(policies.policies, file);
    if (same) return;
    log.info("Group sandbox settings changed in config.json; in force from the next tool call");
  }

  /** The file, read and parsed; undefined when it cannot be, which is logged and refused (a read that failed is looked at again next call). */
  private readOrRefuse(): ConfigRead | undefined {
    let text: string;
    try {
      text = readFileSync(this.configPath, "utf-8");
    } catch (err) {
      // May well be over by the next call: look again then.
      this.seen = undefined;
      log.warn({ err }, "config.json changed but cannot be read; the group sandbox settings in force stay for now");
      this.refused(["config.json cannot be read"]);
      return undefined;
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch (err) {
      log.warn({ err }, "config.json changed but is not valid JSON; the group sandbox settings in force stay");
      this.refused(["config.json is not valid JSON"], text);
      return undefined;
    }
    if (!isRecord(file)) {
      log.warn("config.json changed but is not an object; the group sandbox settings in force stay");
      this.refused(["config.json is not an object"], text);
      return undefined;
    }
    return { text, file };
  }

  /** The file's `groupPolicies`, judged against the disk with these programs running. */
  private policiesIn(file: Record<string, unknown>, programPaths: string[]): GroupPoliciesParse {
    const policies = parseGroupPolicies(file.groupPolicies, file, placesFor({ ...this.live, programPaths }, { deep: true, file }));
    // The start's setting, wrong by the disk in the places the start already
    // told: again what the start made of it. Anything else is refused.
    const start = this.live.groupPolicyStart;
    if (!policies.ok && policies.fromDisk && start?.withheld.length && JSON.stringify(file.groupPolicies) === start.raw) {
      const again = withoutFromDisk(policies.fromDisk);
      if (JSON.stringify(again.withheld) === JSON.stringify(start.withheld)) return { ok: true, policies: again.policies };
    }
    return policies;
  }

  /**
   * Tells the owner which groups' standing as the owner's equal differs from
   * what this run treats them as (a restart settles it), or forgets the last
   * such notice when none does. Against who this run treats as the owner, not
   * the last look: a grant may have loaded this file already.
   */
  private tellOwnerMoves(policies: GroupPolicies, file: Record<string, unknown>): void {
    const owners = ownerPolicyGroups(policies);
    const listed = Array.isArray(file.groupFullAccess) ? file.groupFullAccess as unknown[] : [];
    const running = this.live.groupFullAccess ?? [];
    for (const key of owners) this.ownersByPolicy.add(key);
    const moved = [...new Set([...this.ownersByPolicy, ...Object.keys(policies)])]
      .filter((key) => running.includes(key) !== (owners.includes(key) || listed.includes(key)));
    if (moved.length) this.tell({ kind: "restart", groups: moved });
    else this.told = "";
  }

  private stamp(): string | undefined {
    try {
      const s = statSync(this.configPath, { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    } catch {
      return undefined;
    }
  }
}
