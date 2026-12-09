import { Command } from "commander";
import { runWebCommand } from "./web-link.js";

export const webCommand = new Command("web")
  .description("Print the private link to Tomo's web UI")
  .option("--open", "Also open it in your browser (macOS)", false)
  .action(async (opts: { open?: boolean }) => {
    process.exit(await runWebCommand(opts));
  });
