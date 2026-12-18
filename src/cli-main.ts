import { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cronCommand } from "./cli/cron.js";
import { startCommand } from "./cli/start.js";
import { initCommand } from "./cli/init.js";
import { stopCommand, restartCommand, logsCommand, continuityCommand } from "./cli/daemon.js";
import { statusCommand } from "./cli/status.js";
import { sessionsCommand } from "./cli/sessions.js";
import { lcmCommand } from "./cli/lcm.js";
import { configCommand } from "./cli/config/index.js";
import { uninstallCommand } from "./cli/uninstall.js";
import { backupCommand } from "./cli/backup.js";
import { updateCommand } from "./cli/update.js";
import { watchCommand } from "./cli/watch.js";
import { todoCommand } from "./cli/todo.js";
import { memoryCommand } from "./cli/memory.js";
import { dbCommand } from "./cli/db.js";
import { autostartCommand } from "./cli/autostart.js";
import { webCommand } from "./cli/web.js";
import { loginCommand } from "./cli/login.js";
import { doctorCommand } from "./cli/doctor.js";
import { runtimeCommand } from "./cli/runtime.js";
import { welcomeText } from "./cli/welcome.js";
import { defaultRuntimePaths } from "./runtime-paths.js";

// Read version at runtime from package.json (works in dev via tsx and after
// build under dist/) so it can't drift from package.json on release bumps.
const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf-8"),
) as { version: string };

const program = new Command()
  .name("tomo")
  .description("Tomo — personal assistant powered by Claude")
  .version(pkg.version);

program.addCommand(initCommand);
program.addCommand(loginCommand);
program.addCommand(configCommand);
program.addCommand(startCommand);
program.addCommand(stopCommand);
program.addCommand(restartCommand);
program.addCommand(statusCommand);
program.addCommand(doctorCommand);
program.addCommand(watchCommand);
program.addCommand(webCommand);
program.addCommand(logsCommand);
program.addCommand(cronCommand);
program.addCommand(continuityCommand);
program.addCommand(sessionsCommand);
program.addCommand(lcmCommand);
program.addCommand(uninstallCommand);
program.addCommand(backupCommand);
program.addCommand(updateCommand);
program.addCommand(todoCommand);
program.addCommand(memoryCommand);
program.addCommand(dbCommand);
program.addCommand(autostartCommand);
program.addCommand(runtimeCommand);
// Dispatched in cli.ts before this file loads; listed here for --help.
program
  .command("task-bridge")
  .description("Stdio MCP server for a sub-session run by another agent CLI (started by Tomo, not by hand)")
  .action(async () => {
    const { taskBridgeMain } = await import("./cli/task-bridge.js");
    await taskBridgeMain();
  });

const welcome = welcomeText(process.argv, existsSync(defaultRuntimePaths.configPath), process.stderr.isTTY === true);
if (welcome) process.stderr.write(welcome);

program.parse();
