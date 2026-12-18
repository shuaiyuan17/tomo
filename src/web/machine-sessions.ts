import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import type { WebMachineSession } from "./protocol.js";

/** A found label is kept this long: titles rarely change, and the registry and the task table are not for reading every few seconds. */
const KEEP_MS = 60_000;
/** And that a process has none, this long: a new conversation is registered soon after its process starts. */
const KEEP_MISS_MS = 15_000;
const MAX_RECORD_BYTES = 16 * 1024;

/**
 * Which conversation a `claude` process runs, for the Machine page. The CLI
 * keeps `sessions/<pid>.json` in its config folder while it runs; of that
 * only the session id is taken, and looked up in Tomo's own registry. The
 * command line is never read (it can hold secrets). That file is the CLI's
 * own: where it is missing or says something else, the process simply has no
 * conversation to show.
 */
export class MachineSessions {
  private readonly dir: string;
  private readonly kept = new Map<number, { sessionId: string; at: number; session: WebMachineSession | null }>();
  /** `sdkSessionsDir`: `<config folder>/projects/<workspace>`. `describe`: the labels of these SDK session ids. */
  constructor(sdkSessionsDir: string, private readonly describe: (ids: ReadonlySet<string>) => Map<string, WebMachineSession>,
    private readonly now: () => number = Date.now) {
    this.dir = join(dirname(dirname(sdkSessionsDir)), "sessions");
  }

  async of(pids: readonly number[]): Promise<Map<number, WebMachineSession>> {
    const ids = new Map((await Promise.all(pids.map(async (pid) => [pid, await this.sessionId(pid)] as const)))
      .flatMap(([pid, id]) => id ? [[pid, id] as const] : []));
    for (const pid of this.kept.keys()) if (!ids.has(pid)) this.kept.delete(pid);
    const fresh = (pid: number, id: string) => { const kept = this.kept.get(pid); return kept?.sessionId === id && Math.abs(this.now() - kept.at) < (kept.session ? KEEP_MS : KEEP_MISS_MS); };
    const stale = new Set([...ids].filter(([pid, id]) => !fresh(pid, id)).map(([, id]) => id));
    if (stale.size) {
      const found = this.describe(stale);
      for (const [pid, sessionId] of ids) {
        if (!stale.has(sessionId)) continue;
        this.kept.set(pid, { sessionId, at: this.now(), session: found.get(sessionId) ?? null });
      }
    }
    return new Map([...this.kept].flatMap(([pid, { session }]) => session ? [[pid, session] as const] : []));
  }

  private async sessionId(pid: number): Promise<string | null> {
    try {
      const file = await open(join(this.dir, `${pid}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const buffer = Buffer.alloc(MAX_RECORD_BYTES);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const record = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as { pid?: unknown; sessionId?: unknown } | null;
        return record?.pid === pid && typeof record.sessionId === "string" ? record.sessionId : null;
      } finally { await file.close(); }
    } catch { return null; }
  }
}
