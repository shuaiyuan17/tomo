import { readFileSync, statSync } from "node:fs";
import type { GroupSandboxConfig } from "../agent/group-fs-policy.js";
import { groupShellAllowlistSchema, groupSandboxSchema } from "../config-group-sandbox.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";

/**
 * `groupSandbox` and the older `groupShellAllowlist`, followed in config.json
 * while Tomo runs: an edit by hand applies from the group's next tool call,
 * in either direction, instead of at the next restart (#1003).
 *
 * Only these two settings. `groupFullAccess` decides a session's prompt and
 * tools when it is built, so it stays a restart setting, like the rest.
 *
 * A file that is missing, unreadable, half written or holds an invalid value
 * is not an empty one: what is in force stays, and the log says so. Both
 * settings change together or not at all.
 */
export class GroupSandboxReload {
  /** The file as last read. Unset at first: it may have changed since the start read it. */
  private seen: string | undefined;

  constructor(
    private readonly configPath: string,
    private readonly live: { groupSandbox: GroupSandboxConfig; groupShellAllowlist: string[] },
  ) {}

  /** Cheap when nothing changed (one stat): called on every guarded tool call. */
  refresh(): void {
    const stamp = this.stamp();
    if (stamp === undefined || stamp === this.seen) return;
    this.seen = stamp;
    let text: string;
    try {
      text = readFileSync(this.configPath, "utf-8");
    } catch (err) {
      // May well be over by the next call: look again then.
      this.seen = undefined;
      log.warn({ err }, "config.json changed but cannot be read; the group sandbox settings in force stay for now");
      return;
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch (err) {
      log.warn({ err }, "config.json changed but is not valid JSON; the group sandbox settings in force stay");
      return;
    }
    if (!isRecord(file)) {
      log.warn("config.json changed but is not an object; the group sandbox settings in force stay");
      return;
    }
    // Only a setting that is not there is a default; an explicit null is a mistake, and changes nothing.
    const sandbox = groupSandboxSchema.safeParse(file.groupSandbox === undefined ? {} : file.groupSandbox);
    const allowlist = groupShellAllowlistSchema.safeParse(file.groupShellAllowlist === undefined ? [] : file.groupShellAllowlist);
    if (!sandbox.success || !allowlist.success) {
      log.warn({ issues: [...(sandbox.error?.issues ?? []), ...(allowlist.error?.issues ?? [])].map((i) => `${i.path.join(".")}: ${i.message}`) },
        "config.json changed but its groupSandbox or groupShellAllowlist is not valid; the settings in force stay");
      return;
    }
    if (JSON.stringify([sandbox.data, allowlist.data]) === JSON.stringify([this.live.groupSandbox, this.live.groupShellAllowlist])) return;
    this.live.groupSandbox = sandbox.data;
    this.live.groupShellAllowlist = allowlist.data;
    log.info("Group sandbox settings changed in config.json; in force from the next tool call");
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
