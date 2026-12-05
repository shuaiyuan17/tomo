import { Command } from "commander";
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

const reinstallCommand = new Command("reinstall")
  .description("Rewrite the LaunchAgent from this version of Tomo and reload it (restarts Tomo)")
  .action(async () => {
    if (!isMacOS()) { console.error("Autostart is only supported on macOS."); process.exitCode = 1; return; }
    if (!isAutostartEnabled()) {
      console.error("Autostart is not enabled. Enable it with `tomo config` → Autostart.");
      process.exitCode = 1;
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
