/**
 * Which sessions called `send_message` while someone was watching, and where
 * their direct sends went out. Noted by the tool's own handler
 * (`mcp/message-tools.ts`) and by the direct send itself
 * (`ProactiveSendService.sendToSession`), which every runtime runs: Claude
 * through the in-process MCP server, OpenCode through Tomo's plugin. Runtime
 * events (a `tool.start` on the watch bus) are not shared by both, and a tool
 * name match would also take `unsend_message`.
 */
interface Watcher { attempted(): void; delivered(target: string): void }
const watchers = new Map<string, Set<Watcher>>();

/** A `send_message` call made by `key`'s session (any mode, whether or not it went through). */
export function noteSendAttempt(key: string | undefined): void {
  if (key === undefined) return;
  for (const watcher of watchers.get(key) ?? []) watcher.attempted();
}

/** A direct send by `key`'s session reached `target`'s chat (its text, or at least one attachment). */
export function noteDirectSend(key: string | undefined, target: string): void {
  if (key === undefined) return;
  for (const watcher of watchers.get(key) ?? []) watcher.delivered(target);
}

/**
 * Watches `key` until `stop()`, which says whether its session called
 * `send_message` meanwhile. `deliveredTo`: did a direct send of its own reach
 * that session's chat so far?
 */
export function watchSendAttempts(key: string): { stop: () => boolean; deliveredTo: (target: string) => boolean } {
  let sent = false;
  const reached = new Set<string>();
  const watcher: Watcher = { attempted: () => { sent = true; }, delivered: (target) => { reached.add(target); } };
  const set = watchers.get(key) ?? new Set();
  set.add(watcher);
  watchers.set(key, set);
  return {
    stop: () => {
      set.delete(watcher);
      if (set.size === 0 && watchers.get(key) === set) watchers.delete(key);
      return sent;
    },
    deliveredTo: (target) => reached.has(target),
  };
}
