#!/usr/bin/env node
import { Command } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cronCommand } from "./cli/cron.js";
import { startCommand } from "./cli/start.js";
import { initCommand } from "./cli/init.js";
import { stopCommand, restartCommand, logsCommand, continuityCommand } from "./cli/daemon.js";
import { statusCommand } from "./cli/status.js";
import { sessionsCommand } from "./cli/sessions.js";
import { migrateCommand } from "./cli/migrate.js";
import { lcmCommand } from "./cli/lcm.js";
import { configCommand } from "./cli/config/index.js";
import { uninstallCommand } from "./cli/uninstall.js";
import { backupCommand } from "./cli/backup.js";
import { updateCommand } from "./cli/update.js";
import { watchCommand } from "./cli/watch.js";
import { usageCommand } from "./cli/usage.js";
import { todoCommand } from "./cli/todo.js";
import { dbCommand } from "./cli/db.js";
import { autostartCommand } from "./cli/autostart.js";
import { heavyLockCommand } from "./cli/heavy-lock.js";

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
program.addCommand(configCommand);
program.addCommand(startCommand);
program.addCommand(stopCommand);
program.addCommand(restartCommand);
program.addCommand(statusCommand);
program.addCommand(watchCommand);
program.addCommand(logsCommand);
program.addCommand(cronCommand);
program.addCommand(continuityCommand);
program.addCommand(migrateCommand);
program.addCommand(sessionsCommand);
program.addCommand(lcmCommand);
program.addCommand(uninstallCommand);
program.addCommand(backupCommand);
program.addCommand(updateCommand);
program.addCommand(usageCommand);
program.addCommand(todoCommand);
program.addCommand(dbCommand);
program.addCommand(autostartCommand);
program.addCommand(heavyLockCommand);

program.parse();
