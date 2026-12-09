import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Run a command in its own session (`detached`: setsid), output to `logPath`,
 * and wait for it. Whoever kills this process, or its process group, does not
 * stop the child: Tomo's shell tool runs commands in a group the daemon kills
 * when it shuts down, so a command that stops the daemon would otherwise die
 * with it, half done. Output goes to a file, not a pipe, so the child never
 * dies writing to a reader that is gone. Resolves to the child's exit code.
 */
export function runDetachedAndWait(execPath: string, args: string[], logPath: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "w", 0o600);
  try {
    const child = spawn(execPath, args, { detached: true, stdio: ["ignore", fd, fd], env });
    return new Promise((resolve) => {
      child.once("error", () => resolve(1));
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    closeSync(fd);
  }
}
