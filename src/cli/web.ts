import { Command } from "commander";
import { runWebCommand } from "./web-link.js";

export const webCommand = new Command("web")
  .description("Print the private link to Tomo's web UI")
  .option("--open", "Also open it in your browser (macOS)", false)
  .option("--tailscale", "Share the web UI with your own devices (Tomo for iOS) through Tailscale Serve", false)
  .option("--yes", "With --tailscale: don't ask before changing Tailscale's settings", false)
  .action(async (opts: { open?: boolean; tailscale?: boolean; yes?: boolean }) => {
    if (opts.tailscale) process.exit(await runTailscaleCommand(Boolean(opts.yes)));
    process.exit(await runWebCommand(opts));
  });

async function runTailscaleCommand(assumeYes: boolean): Promise<number> {
  const p = await import("@clack/prompts");
  const { spawn } = await import("node:child_process");
  const { config } = await import("../config.js");
  const { getRunningPid } = await import("./status-info.js");
  const { loadConfig, saveConfig } = await import("./config/shared.js");
  const { readWebAccessLinks } = await import("./web-link.js");
  const { readWebStatus } = await import("../web/status-file.js");
  const ts = await import("./tailscale-serve.js");
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  return ts.runTailscaleSetup({
    port: config.web.port,
    webEnabled: Boolean(config.web.enabled),
    externalOrigin: config.web.externalOrigin ?? null,
    tailnetPairing: config.web.tailnetPairing !== false,
    tailnetOwner: config.web.tailnetOwner ?? null,
    run: ts.runTailscaleQuietly,
    runInteractive: ts.runTailscaleInteractive,
    commands: ts.tailscaleCommands(),
    confirm: async (message) => {
      if (!interactive) return null;
      const answer = await p.confirm({ message, initialValue: true });
      return p.isCancel(answer) ? null : answer;
    },
    assumeYes,
    saveExternalOrigin: (origin) => {
      const cfg = loadConfig();
      const web = cfg.web && typeof cfg.web === "object" && !Array.isArray(cfg.web) ? cfg.web as Record<string, unknown> : {};
      cfg.web = { ...web, externalOrigin: origin };
      saveConfig(cfg);
    },
    daemonRunning: () => getRunningPid() !== null,
    webServing: () => {
      const pid = getRunningPid();
      const record = readWebStatus(config.tomoHome);
      return pid !== null && record?.daemonPid === pid && record.state === "running";
    },
    restart: () => new Promise((resolve) => {
      const cli = process.argv[1];
      if (cli === undefined) { resolve(false); return; }
      const child = spawn(process.execPath, [...process.execArgv, cli, "restart"], { stdio: "inherit" });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    }),
    accessLinks: () => readWebAccessLinks(config.tomoHome),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
