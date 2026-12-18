import { localDateTag } from "./blocks.js";

/**
 * How a summary call reads one piece of a conversation, whichever runtime
 * recorded it (`force-compact.ts`, `runtime/opencode/context-view.ts`).
 */

/** What is kept of one tool result, and of one tool call's input. */
const TOOL_RESULT_CHARS = 1_500;
const TOOL_INPUT_CHARS = 300;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD HH:MM`; "?" without a time that can be read. */
export function summaryStamp(time: string | undefined): string {
  if (!time) return "?";
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return "?";
  return `${localDateTag(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more chars]`;
}

export function toolCallText(name: unknown, input: unknown): string {
  return `[called ${String(name ?? "tool")} ${clip(JSON.stringify(input ?? {}), TOOL_INPUT_CHARS)}]`;
}

export function toolResultText(text: string, isError = false): string {
  return `[tool result${isError ? " (error)" : ""}: ${clip(text, TOOL_RESULT_CHARS)}]`;
}
