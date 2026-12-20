/**
 * Which sessions called `send_message` while someone was watching. Noted by
 * the tool's own handler (`mcp/message-tools.ts`), which every runtime runs:
 * Claude through the in-process MCP server, OpenCode through Tomo's plugin.
 * Runtime events (a `tool.start` on the watch bus) are not shared by both, and
 * a tool name match would also take `unsend_message`.
 */
const watchers = new Map<string, Set<() => void>>();

/** A `send_message` call made by `key`'s session (any mode, whether or not it went through). */
export function noteSendAttempt(key: string | undefined): void {
  if (key === undefined) return;
  for (const seen of watchers.get(key) ?? []) seen();
}

/** Watches `key` until `stop()`, which says whether its session called `send_message` meanwhile. */
export function watchSendAttempts(key: string): { stop: () => boolean } {
  let sent = false;
  const seen = () => { sent = true; };
  const set = watchers.get(key) ?? new Set();
  set.add(seen);
  watchers.set(key, set);
  return {
    stop: () => {
      set.delete(seen);
      if (set.size === 0 && watchers.get(key) === set) watchers.delete(key);
      return sent;
    },
  };
}
