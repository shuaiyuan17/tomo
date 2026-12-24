import { Command } from "commander";
import { existsSync } from "node:fs";
import * as p from "@clack/prompts";
import { printBanner } from "../banner.js";
import { isAutostartEnabled, isMacOS } from "../service.js";
import { getDaemonStatus } from "../status-info.js";
import { formatDuration } from "../../cron/format.js";
import { configIssues } from "../../config.js";
import { CONFIG_BACKUP_PATH, CONFIG_PATH, ConfigReadError, configSaveCount, loadConfig } from "./shared.js";
import { configModel } from "./model.js";
import { configAutostart } from "./autostart.js";
import { configChannels } from "./channels.js";
import { configOwner } from "./owner.js";
import { configGroups } from "./groups.js";
import { configSessions } from "./sessions.js";
import { configCron } from "./cron.js";
import { configCostAnalysis } from "./costs.js";
import { configAnthropicAuth } from "./auth.js";
import { configLanguage } from "./language.js";
import { configProactiveDelivery } from "./proactive.js";
import { configPush } from "./push.js";

export const configCommand = new Command("config")
  .description("Interactive configuration")
  .action(async () => {
    try {
      await runConfig();
    } catch (err) {
      if (!(err instanceof ConfigReadError)) throw err;
      // Backstop only. A ConfigReadError raised by a submenu is caught inside
      // the menu loop and returns the user to the menu (see runConfig); this
      // catches the ones raised outside it.
      p.log.error(`${describeReadFailure(err)}\n${fixHint()}`);
      p.outro("");
      process.exitCode = 1;
    }
  });

function describeReadFailure(err: ConfigReadError): string {
  const detail = err.cause instanceof Error ? err.cause.message : String(err.cause);
  return `Config at ${err.path} could not be read:\n  ${detail}`;
}

/** Reports without ending the command: this action wrote nothing, though earlier submenus may have saved. */
function reportSubmenuReadFailure(err: ConfigReadError): void {
  p.log.error(
    `${describeReadFailure(err)}\n` +
    "This action wrote nothing. Any earlier changes in this session were " +
    "already saved.\n" +
    `${fixHint()}`,
  );
  process.exitCode = 1;
}

function fixHint(): string {
  return existsSync(CONFIG_BACKUP_PATH)
    ? `Fix it by hand, or restore the backup at ${CONFIG_BACKUP_PATH}.`
    : "Fix it by hand. (There is no backup to restore — Tomo only writes one " +
      "when it saves a config it could parse.)";
}

async function runConfig(): Promise<void> {
    printBanner();
    p.intro("Tomo Configuration");
    const savesAtStart = configSaveCount();

    if (!existsSync(CONFIG_PATH)) {
      p.log.error("No config found. Run `tomo init` first.");
      p.outro("");
      return;
    }

    // A parse failure does not end the command, but takes every
    // read-modify-write submenu off the menu.
    let readError: ConfigReadError | null = null;
    try {
      loadConfig();
    } catch (err) {
      if (!(err instanceof ConfigReadError)) throw err;
      readError = err;
      p.log.error(
        `${describeReadFailure(err)}\n` +
        "Nothing has been written. Editing is disabled until this is fixed; " +
        "only the views that do not read config.json are available.\n" +
        `${fixHint()}`,
      );
      process.exitCode = 1;
    }

    sayDaemonAndIssues();

    for (;;) {
      const choice = await p.select({
        message: "What would you like to configure?",
        options: menuOptions(readError !== null),
      });

      if (p.isCancel(choice) || choice === "exit") break;

      try {
        const submenu = Object.hasOwn(SUBMENUS, choice) ? SUBMENUS[choice] : undefined;
        if (submenu) await submenu();
      } catch (err) {
        if (!(err instanceof ConfigReadError)) throw err;
        // The config went bad under a running menu: report, and offer only the
        // submenus that do not read the file from the next pass on.
        reportSubmenuReadFailure(err);
        readError = err;
      }
    }

    // A submenu can fail on a config that went bad after an earlier one saved.
    const saved = configSaveCount() > savesAtStart;
    p.outro(!readError
      ? "Restart tomo for changes to take effect."
      : saved
        ? "Earlier changes in this session were saved. Fix the error above, then restart tomo for them to take effect."
        : "Config was not modified. Fix the parse error, then run `tomo config` again.");
}

/** Each menu choice's submenu. */
const SUBMENUS: Record<string, () => Promise<void>> = {
  model: configModel,
  auth: configAnthropicAuth,
  channels: configChannels,
  owner: configOwner,
  groups: configGroups,
  sessions: configSessions,
  language: configLanguage,
  proactive: configProactiveDelivery,
  push: configPush,
  cron: configCron,
  costs: configCostAnalysis,
  autostart: configAutostart,
};

function sayDaemonAndIssues(): void {
  const daemon = getDaemonStatus();
  if (daemon.pid) {
    const uptime = daemon.uptimeMs !== null ? `, up ${formatDuration(daemon.uptimeMs)}` : "";
    p.log.info(`Daemon: running (PID ${daemon.pid}${uptime})`);
  } else {
    p.log.warn("Daemon: not running — start it with `tomo start`.");
  }

  if (configIssues.length > 0) {
    p.log.warn(
      `Config has ${configIssues.length} issue${configIssues.length === 1 ? "" : "s"} — the daemon will refuse to start:\n` +
      configIssues.map((issue) => `  ✗ ${issue}`).join("\n"),
    );
  }
}

/** With the config unreadable, only the submenus that read none of it. */
function menuOptions(unreadable: boolean): Array<{ value: string; label: string; hint?: string }> {
  // `sessions` belongs here: all its actions save.
  const options: Array<{ value: string; label: string; hint?: string }> = unreadable ? [] : [
    { value: "auth", label: "Anthropic authentication", hint: "Claude subscription or API key" },
    { value: "model", label: "Model", hint: "set default model" },
    { value: "owner", label: "Owner", hint: "who Tomo works for: your Telegram ID and iMessage handles" },
    { value: "channels", label: "Channels", hint: "manage channel connections" },
    { value: "groups", label: "Group chats", hint: "activation secret; groups are off until activated" },
    { value: "sessions", label: "Sessions", hint: "view and configure sessions" },
    { value: "language", label: "Language", hint: "English or 简体中文, for Tomo's own messages" },
    { value: "proactive", label: "Proactive messages", hint: "your chat, or the app with a ping" },
    { value: "push", label: "Push / 推送", hint: "notifications in Tomo for iOS, through a relay" },
  ];
  // These read no config at all, so they stay available.
  options.push(
    { value: "cron", label: "Scheduled tasks", hint: "cron job status" },
    { value: "costs", label: "Cost analysis", hint: "usage and spending breakdown" },
  );
  if (isMacOS()) {
    options.push({
      value: "autostart",
      label: "Autostart",
      hint: isAutostartEnabled() ? "enabled" : "disabled",
    });
  }
  options.push({ value: "exit", label: "Exit" });
  return options;
}
