import { SEND_MARKER } from "../../src/sessions/send-marker.js";
import { i18n } from "./i18n/index.js";

/** What SEND_MARKER says. The transcript keeps the marker (recall reads it); the chat shows it as a label, never as text. */
export type SendMarker = { kind: "proactive" } | { kind: "summoned"; from: string };

/** Pull the send marker off the front of an assistant message; anything else is left as it is. */
export function parseSendMarker(role: string, content: string): { sent?: SendMarker; body: string } {
  if (role !== "assistant") return { body: content };
  const match = SEND_MARKER.exec(content);
  if (!match) return { body: content };
  const [whole, , from] = match;
  return { sent: from === undefined ? { kind: "proactive" } : { kind: "summoned", from }, body: content.slice(whole.length) };
}

/** The label a marked message carries in its header. */
export function sendMarkerLabel(sent: SendMarker): string {
  return sent.kind === "proactive" ? i18n.t("chat:message.proactive") : i18n.t("chat:message.sentFrom", { from: sent.from });
}
