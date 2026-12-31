import { Command } from "commander";
import { existsSync } from "node:fs";
import * as p from "@clack/prompts";
import { printBanner } from "./banner.js";
import { disableAutostart, isAutostartEnabled, isMacOS } from "./service.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { INSTALL } from "../install-kind.js";
import { readLivePidFileRecord, stopRecordedDaemon } from "./pidfile.js";

const PID_FILE = defaultRuntimePaths.pidFile;

export const uninstallCommand = new Command("uninstall")
  .description("Stop Tomo and remove the login-item (keeps your data)")
  .action(async () => {
    printBanner();
    p.intro("Uninstall Tomo");

    p.note(
      [
        "This will:",
        "  • Stop Tomo if it's running",
        "  • Remove the login-item (if autostart is enabled)",
        "",
        "Your data in ~/.tomo/ will be kept. To also delete it,",
        "remove ~/.tomo/ manually after.",
      ].join("\n"),
      "What will happen",
    );

    const confirm = await p.confirm({
      message: "Continue?",
      initialValue: false,
    });
    if (p.isCancel(confirm) || !confirm) {
      p.cancel("Uninstall cancelled.");
      return;
    }

    if (isMacOS() && isAutostartEnabled()) {
      const s = p.spinner();
      s.start("Removing login-item");
      try {
        await disableAutostart();
        s.stop("Login-item removed");
      } catch (err) {
        s.stop("Could not remove login-item");
        p.log.warn((err as Error).message);
      }
    }

    await stopPidfileTomo();

    p.note(
      [
        "Your data is preserved at ~/.tomo/",
        "",
        ...(INSTALL.kind === "app"
          ? [`To also remove ${INSTALL.name}, uninstall it with Homebrew,`, "or move it to the Trash if Homebrew didn't install it."]
          : ["To also remove the Tomo binary:", "  npm uninstall -g tomo-ai"]),
      ].join("\n"),
      "Done",
    );
    p.outro("Tomo uninstalled.");
  });

async function stopPidfileTomo(): Promise<void> {
  if (!existsSync(PID_FILE)) return;
  const s = p.spinner();
  s.start("Stopping Tomo");
  try {
    // Signal only a pid that is still the daemon we recorded, and wait for
    // the exit rather than report it. The daemon releases its own pid file;
    // a stale one is swept below so `~/.tomo` is left clean.
    const result = await stopRecordedDaemon(PID_FILE);
    // Sweep a stale file under the pid-file lock, so a claim a concurrent
    // `tomo start` has just taken is never unlinked. (The daemon that just
    // exited released its own.)
    readLivePidFileRecord(PID_FILE);
    s.stop(result === null ? "Nothing to stop" : "Tomo stopped");
  } catch (err) {
    s.stop("Could not stop Tomo");
    p.log.warn((err as Error).message);
  }
}
