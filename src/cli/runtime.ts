import type { RunResult } from "../runtime/opencode/install.js";
import { Command } from "commander";

/**
 * `tomo runtime`: the optional agent runtimes Tomo can install beside the
 * built-in Claude one. Today that is OpenCode, which is off unless
 * `runtimes.opencode.enabled` is set; installing it changes nothing by itself.
 */
export const runtimeCommand = new Command("runtime")
  .description("Install, check or remove an optional agent runtime (opencode)");

const KNOWN = ["opencode"];

function requireKnown(name: string): void {
  if (KNOWN.includes(name)) return;
  console.error(`Unknown runtime "${name}". Known: ${KNOWN.join(", ")}.`);
  process.exit(1);
}

async function load() {
  const { defaultRuntimePaths } = await import("../runtime-paths.js");
  const install = await import("../runtime/opencode/install.js");
  return { tomoHome: defaultRuntimePaths.tomoHome, ...install };
}

/** Said before the download: what is about to land on disk. */
export const OPENCODE_INSTALL_NOTE = "About 360 MB, installed only because you asked. The pinned tree includes a prebuilt library with LGPL-licensed FFmpeg code (from @opentui/core), and `npm audit` reports advisories in it.";

/** One line for a status, shared with `tomo doctor`'s wording. */
function describeRuntimeStatus(status: import("../runtime/opencode/install.js").OpencodeRuntimeStatus): string {
  switch (status.state) {
    case "installed": return `installed (@opencode/sdk ${status.version}) in ${status.dir}`;
    case "missing": return `not installed (this Tomo uses @opencode/sdk ${status.pinned})`;
    case "outdated": return `@opencode/sdk ${status.version} is installed, and this Tomo needs ${status.pinned}`;
    case "broken": return `the install in ${status.dir} is not usable (${status.detail})`;
  }
}

runtimeCommand
  .command("install <runtime>")
  .description("Download the runtime's pinned packages into ~/.tomo/data, on demand (opencode: about 360 MB, includes LGPL-licensed FFmpeg code; `npm audit` reports advisories in it)")
  .option("--force", "Install again even when the pinned version is already installed (with Tomo stopped)", false)
  .action(async (name: string, opts: { force?: boolean }) => {
    requireKnown(name);
    const { tomoHome, installOpencodeRuntime, opencodeRuntimeDir, OPENCODE_SDK_VERSION } = await load();
    try {
      const { status, changed } = await installOpencodeRuntime(tomoHome, {
        force: Boolean(opts.force),
        run: (command, args, cwd) => {
          console.log(`Installing @opencode/sdk ${OPENCODE_SDK_VERSION} into ${opencodeRuntimeDir(tomoHome)} ...`);
          console.log(OPENCODE_INSTALL_NOTE);
          return runInstall(command, args, cwd);
        },
      });
      console.log(`OpenCode runtime: ${describeRuntimeStatus(status)}`);
      console.log(changed ? "Restart Tomo (`tomo restart`) for a running Tomo to see it." : "Nothing to do (`--force` installs it again).");
    } catch (err) {
      console.error(`Install failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

runtimeCommand
  .command("status [runtime]")
  .description("Say whether the runtime is installed, and which version")
  .action(async (name: string | undefined) => {
    if (name !== undefined) requireKnown(name);
    const { tomoHome, opencodeRuntimeStatus } = await load();
    const status = opencodeRuntimeStatus(tomoHome);
    console.log(`OpenCode runtime: ${describeRuntimeStatus(status)}`);
    if (status.state === "outdated" || status.state === "broken") console.log("Fix: tomo runtime install opencode");
  });

runtimeCommand
  .command("remove <runtime>")
  .description("Delete the runtime's installed packages, with Tomo stopped (its sessions and sign-in are kept)")
  .action(async (name: string) => {
    requireKnown(name);
    const { tomoHome, removeOpencodeRuntime, opencodeRuntimeDir } = await load();
    const dir = opencodeRuntimeDir(tomoHome);
    try {
      console.log(await removeOpencodeRuntime(tomoHome) ? `Removed ${dir}.` : `Nothing to remove (${dir} is not there).`);
    } catch (err) {
      console.error(`Remove failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

export async function runInstall(command: string, args: string[], cwd: string): Promise<RunResult> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", (err) => resolve({ code: null, error: err.message }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}
