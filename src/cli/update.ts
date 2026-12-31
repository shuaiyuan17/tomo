import { Command } from "commander";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { INSTALL } from "../install-kind.js";
import { getCurrentVersion, fetchLatestVersion, isNewer } from "../version.js";

const execFileAsync = promisify(execFile);

export const updateCommand = new Command("update")
  .description("Update Tomo to the latest version and restart")
  .action(async () => {
    const current = getCurrentVersion();
    console.log(`Current version: v${current}`);
    if (INSTALL.kind === "app") {
      console.error(`\`tomo update\` can't update ${INSTALL.name}. Nothing was changed.`);
      process.exit(1);
    }
    console.log("Checking for updates...");

    const latest = await fetchLatestVersion();
    if (!latest) {
      console.error("Failed to check npm registry. Please try again later.");
      process.exit(1);
    }

    // Only ever upward: an older release would refuse the newer build's tomo.db.
    if (!isNewer(latest, current)) {
      console.log(latest === current
        ? `Already on the latest version (v${current}).`
        : `v${current} is newer than the latest release (v${latest}); nothing to update.`);
      return;
    }

    console.log(`New version available: v${latest}`);
    console.log("Updating...");

    try {
      const { stdout, stderr } = await execFileAsync("npm", ["install", "-g", "tomo-ai@latest"], {
        timeout: 120_000,
      });
      if (stdout.trim()) console.log(stdout.trim());
      if (stderr.trim()) console.error(stderr.trim());
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      console.error(`Update failed: ${e.stderr || e.message}`);
      process.exit(1);
    }

    console.log(`Updated to v${latest}. Restarting...`);

    const child = spawnPostUpdateRestart(current, latest);
    child.on("exit", (code) => process.exit(code ?? 0));
  });

/**
 * Re-exec the CLI to restart the daemon, passing the update reason as one argv
 * entry. Never `shell: true`: Node would hand the joined, unquoted command to
 * `sh -c`, word-splitting the reason and making the registry-supplied `latest`
 * a shell metacharacter sink. The PATH lookup is only a fallback for a
 * missing argv[1].
 */
export function spawnPostUpdateRestart(
  current: string,
  latest: string,
  spawnFn: typeof spawn = spawn,
): ReturnType<typeof spawn> {
  const reason = `Updated from v${current} to v${latest}`;
  const cli = process.argv[1];
  return cli
    ? spawnFn(process.execPath, [cli, "restart", "--reason", reason], { stdio: "inherit" })
    : spawnFn("tomo", ["restart", "--reason", reason], { stdio: "inherit" });
}
