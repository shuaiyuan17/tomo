import { Command, Option } from "commander";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { runDetachedAndWait } from "./detached-run.js";
import {
  checkAutostartDrift,
  enableAutostart,
  isAutostartEnabled,
  isMacOS,
  LAUNCH_AGENT_PLIST_PATH,
} from "./service.js";

/** The lines `tomo status` and `tomo autostart check` print for a stale plist. */
export function renderAutostartDrift(drift: NonNullable<ReturnType<typeof checkAutostartDrift>>): string[] {
  return [
    `Autostart: the installed LaunchAgent is out of date (${drift.plistPath})`,
    ...drift.differences.map((d) => `  ≠ ${d}`),
    `  Reinstall it with \`${drift.reinstallCommand}\` (restarts Tomo)`,
  ];
}

const checkCommand = new Command("check")
  .description("Compare the installed LaunchAgent with what this version of Tomo would install")
  .action(() => {
    if (!isMacOS()) { console.log("Autostart is only supported on macOS."); return; }
    if (!isAutostartEnabled()) { console.log("Autostart is not enabled."); return; }
    const drift = checkAutostartDrift();
    if (!drift) { console.log(`Autostart: up to date (${LAUNCH_AGENT_PLIST_PATH})`); return; }
    console.log(renderAutostartDrift(drift).join("\n"));
    process.exitCode = 1;
  });

/** Where a reinstall's own output goes (see the reinstall command). */
const REINSTALL_LOG_PATH = join(defaultRuntimePaths.logsDir, "autostart-reinstall.log");

const reinstallCommand = new Command("reinstall")
  .description("Rewrite the LaunchAgent from this version of Tomo and reload it (restarts Tomo)")
  .addOption(new Option("--detached-worker", "internal: the reinstall itself, in its own session").hideHelp())
  .action(async (opts: { detachedWorker?: boolean }) => {
    if (!isMacOS()) { console.error("Autostart is only supported on macOS."); process.exitCode = 1; return; }
    if (!isAutostartEnabled()) {
      console.error("Autostart is not enabled. Enable it with `tomo config` → Autostart.");
      process.exitCode = 1;
      return;
    }
    if (!opts.detachedWorker) {
      // The reinstall stops Tomo. Run from Tomo's own shell tool, it would be
      // killed with the daemon before the new plist is written, so it runs in
      // its own session, which outlives this process if need be.
      console.log(`Reinstalling the LaunchAgent (output also in ${REINSTALL_LOG_PATH})…`);
      const cli = process.argv[1];
      if (cli === undefined) { console.error("Cannot determine the tomo CLI path."); process.exitCode = 1; return; }
      const code = await runDetachedAndWait(process.execPath, [...process.execArgv, cli, "autostart", "reinstall", "--detached-worker"], REINSTALL_LOG_PATH);
      try { process.stdout.write(readFileSync(REINSTALL_LOG_PATH, "utf8")); } catch { /* nothing written */ }
      process.exitCode = code;
      return;
    }
    await enableAutostart();
    const drift = checkAutostartDrift();
    if (drift) {
      console.log(renderAutostartDrift(drift).join("\n"));
      process.exitCode = 1;
      return;
    }
    console.log(`Autostart reinstalled (${LAUNCH_AGENT_PLIST_PATH}); Tomo is restarting under launchd.`);
  });

export const autostartCommand = new Command("autostart")
  .description("Check or reinstall the macOS LaunchAgent that starts Tomo at login")
  .addCommand(checkCommand)
  .addCommand(reinstallCommand);
