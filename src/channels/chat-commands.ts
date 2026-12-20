import { ownerT, type Locale } from "../i18n/index.js";

/** In menu order. A handler added in `src/agent/commands.ts` must be added here too, or no channel routes it. */
function chatCommandMenu(locale: Locale = "en"): { command: string; description: string }[] {
  const t = ownerT("menu", locale);
  return [
    { command: "new", description: t("new") },
    { command: "rewind", description: t("rewind") },
    { command: "model", description: t("model") },
    { command: "restore", description: t("restore") },
    { command: "login", description: t("login") },
    { command: "mcp", description: t("mcp") },
    { command: "status", description: t("status") },
    { command: "tasks", description: t("tasks") },
    { command: "todo", description: t("todo") },
    { command: "cost", description: t("cost") },
    { command: "usage", description: t("usage") },
    { command: "pet", description: t("pet") },
    { command: "summon", description: t("summon") },
    { command: "dismiss", description: t("dismiss") },
    { command: "pause", description: t("pause") },
    { command: "resume", description: t("resume") },
  ];
}

/** The English menu (Telegram's default, for clients in any other language). */
export const CHAT_COMMANDS: readonly { command: string; description: string }[] = chatCommandMenu("en");

/** Per Telegram `language_code` (language only), beyond the default. */
export const LOCALIZED_CHAT_COMMAND_MENUS: readonly { languageCode: string; commands: { command: string; description: string }[] }[] = [
  { languageCode: "zh", commands: chatCommandMenu("zh-Hans") },
];

export const CHAT_COMMAND_NAMES: readonly string[] = CHAT_COMMANDS.map((c) => c.command);

/** `/task` is an alias of `/tasks`; both reach the handler as "tasks". */
export const TASKS_COMMAND = "tasks";
const TASKS_NAMES = new Set(["task", "tasks"]);

/** Any case and padding; `@botname` only when it matches `botUsername`, as Telegram does. */
export function parseTasksCommand(text: string, botUsername?: string): { args: string } | undefined {
  const [, name, addressee, args] = /^\/([A-Za-z]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  if (name === undefined || !TASKS_NAMES.has(name.toLowerCase())) return undefined;
  if (addressee !== undefined && (!botUsername || addressee.toLowerCase() !== botUsername.toLowerCase())) return undefined;
  return { args: (args ?? "").trim() };
}
