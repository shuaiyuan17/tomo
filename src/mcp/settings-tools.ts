import { z } from "zod";
import type { RuntimeTool } from "../runtime/types.js";
import type { CallerScope } from "./caller-scope.js";
import { defineTool, textResult } from "./define-tool.js";

export const SETTINGS_READ_REFUSAL = "The settings are looked at only from the owner's main conversation, on a turn that is the owner's own: a group has a part in this one. Nothing was read.";
export const SETTINGS_CHANGE_REFUSAL = "A setting is changed only from the owner's main conversation, by that conversation itself (no subagent), on a turn the owner's own message started and no group has a part in. Nothing was changed.";

export const SETTINGS_JOINED_REFUSAL = "The owner's message came in the middle of a turn something else started (a schedule, a heartbeat, a task's report), and a setting is changed only on a turn their own message starts. Nothing was changed. Tell them so, and ask them to say it again once this turn is over.";

/** The owner's everyday settings, for their main conversation alone. Reading needs a turn no group has a part in; a change needs one the owner's own message started. */
export function buildSettingsTools(scope: CallerScope): RuntimeTool[] {
  if (!scope.ownerSession) return [];
  return [
    defineTool(
      "settings",
      [
        "Tomo's everyday settings, the web UI's Settings page: how many background tasks run, where messages Tomo starts go, language, city and the like. With no arguments, lists each with its value, what it takes and when a change applies.",
        "",
        "With `key`, `value` and `quote`, changes one, when the owner asks for it in the message that started this turn, or one they sent since. What `page_only` marks, a setting or one of its values, is theirs to change on that page. When a change waits for a restart, say so; do not restart for it.",
      ].join("\n"),
      {
        key: z.string().optional().describe("The setting to change, as listed."),
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional().describe("Its new value."),
        quote: z.array(z.string().min(1).max(2000)).max(5).optional().describe("The owner's own words asking for it, verbatim, from the message that started this turn or one they sent since. At least 4 letters or digits (a Chinese, Japanese or Korean character counts as 2), unless it is the whole message. Checked."),
      },
      async ({ key, value, quote }, extra) => {
        if (key === undefined && value === undefined && quote === undefined) {
          if (!scope.turns.isOwnAudienceTurn(scope.key)) return textResult(SETTINGS_READ_REFUSAL, true);
          const list = scope.settings.list();
          return list.ok ? textResult(JSON.stringify(list.settings)) : textResult(`settings failed: ${list.error}`, true);
        }
        const turn = scope.ownersTurn(extra);
        if (turn === undefined) return textResult(SETTINGS_CHANGE_REFUSAL, true);
        if (turn === "joined") return textResult(SETTINGS_JOINED_REFUSAL, true);
        if (key === undefined || value === undefined) return textResult("settings failed: a change needs both `key` and `value`. Nothing was changed.", true);
        const done = scope.settings.change({ in: scope.key, since: turn.startedAt, quote: quote ?? [] }, key, value);
        if (!done.ok) return textResult(`settings failed: ${done.error}`, true);
        const effect = done.unused !== undefined ? `Saved, but it does nothing now: ${done.unused}.`
          : done.in_force ? "In force now." : "Saved; it takes effect after Tomo restarts.";
        return textResult(`${done.key}: ${JSON.stringify(done.from)} -> ${JSON.stringify(done.to)}. ${effect}`);
      },
      { searchHint: "change setting config limit tasks language city proactive steering" },
    ),
  ];
}
