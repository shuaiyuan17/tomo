import * as p from "@clack/prompts";
import { PROACTIVE_DELIVERY_MODES, type ProactiveDeliveryMode } from "../../config/turns.js";
import { loadConfig, saveConfig } from "./shared.js";

const LABELS: Record<ProactiveDeliveryMode, { label: string; hint: string }> = {
  chat: { label: "Your chat", hint: "the full message in the chat you last wrote from (default)" },
  app: { label: "The app, plus a ping in your chat", hint: "the message in the web UI / iOS app; your chat gets one short line, never the text" },
  "app-only": { label: "The app only", hint: "the message in the web UI / iOS app; nothing in your chat" },
};

function isMode(value: unknown): value is ProactiveDeliveryMode {
  return typeof value === "string" && (PROACTIVE_DELIVERY_MODES as readonly string[]).includes(value);
}

/** What `tomo config` → Proactive messages shows as the current setting. */
export function proactiveDeliverySummary(current: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const set = isMode(current) ? LABELS[current].label : `${LABELS.chat.label} (not set)`;
  const override = env.TOMO_PROACTIVE_DELIVERY?.trim();
  return override
    ? `Proactive messages: ${set}. TOMO_PROACTIVE_DELIVERY=${override} is set and overrides config.json.`
    : `Proactive messages: ${set}`;
}

/** Set config `proactiveDelivery`: where scheduled jobs, heartbeats, task reports and notices reach the owner. */
export async function configProactiveDelivery(): Promise<void> {
  const cfg = loadConfig();
  p.log.info(proactiveDeliverySummary(cfg.proactiveDelivery));
  p.log.message(
    "Messages Tomo sends on its own (scheduled jobs, heartbeats, task reports, notices). " +
    "Replies to your own messages are not affected. Pictures and files still go to your chat. " +
    "While the web UI is not running, they go to your chat in full.",
  );
  const choice = await p.select({
    message: "Where should they go?",
    options: [
      ...PROACTIVE_DELIVERY_MODES.map((mode) => ({ value: mode as string, label: LABELS[mode].label, hint: LABELS[mode].hint })),
      { value: "back", label: "Back" },
    ],
    initialValue: isMode(cfg.proactiveDelivery) ? cfg.proactiveDelivery : "chat",
  });
  if (p.isCancel(choice) || choice === "back" || !isMode(choice)) return;
  const web = cfg.web as { enabled?: unknown } | undefined;
  if (choice !== "chat" && web?.enabled === false) {
    p.log.warn("The web UI is off (web.enabled is false), so until you turn it on these messages still go to your chat in full.");
  }
  if (choice === "chat") delete cfg.proactiveDelivery;
  else cfg.proactiveDelivery = choice;
  saveConfig(cfg);
  p.log.success(`Proactive messages: ${LABELS[choice].label}`);
}
