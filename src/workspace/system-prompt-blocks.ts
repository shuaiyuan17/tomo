/**
 * The system prompt as a cross-session-cacheable prefix and a per-session
 * suffix, split by the SDK's `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`. There are three
 * prefix variants (DM, the DM's shared variant, group). Nothing naming one
 * session or varying per session (key, title, participants, model) may go
 * before the marker: one byte and every session caches its own copy. Dynamic
 * sections have no leading blank line, as the CLI joins blocks with one when
 * it flattens them.
 */

import { neutralizeTomoEventTags } from "../tomo-event.js";
import { groupMemoryDir } from "./memory-index.js";

/** Restated, not imported: most tests mock the SDK without it. Typed as the SDK's literal, so tsc catches a change. */
type SdkBoundary = typeof import("@anthropic-ai/claude-agent-sdk")["SYSTEM_PROMPT_DYNAMIC_BOUNDARY"];
export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY: SdkBoundary = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";

export interface SessionPromptContext {
  sessionKey: string;
  sdkSessionId?: string;
  group?: {
    chatTitle?: string;
    participants?: string[];
    isPassive: boolean;
    /** The group's policy has `strictDelivery`: its reply text is never posted. */
    strictDelivery?: boolean;
  };
}

/** The `# SESSION` block: everything that identifies this one session. */
export function renderSessionSection(ctx: SessionPromptContext): string {
  const lines = [
    "# SESSION",
    `- Session key: ${ctx.sessionKey}`,
  ];
  if (ctx.sdkSessionId) {
    lines.push(`- SDK session ID: ${ctx.sdkSessionId}`);
  }
  if (ctx.group) {
    const g = ctx.group;
    lines.push("");
    lines.push("## Group Chat Context");
    // The group names itself and its members: outside text, kept to its own
    // line and unable to open a harness envelope.
    if (g.chatTitle) lines.push(`- Group title: ${JSON.stringify(oneLine(g.chatTitle))}`);
    if (g.participants && g.participants.length > 0) {
      lines.push(`- Known participants: ${g.participants.map(oneLine).join(", ")}`);
    }
    lines.push("- Incoming messages identify the sender. A canonical PEOPLE name in parentheses refers to the same person.");
    // Per group, so it lives here and not in the shared, cacheable prompt.
    lines.push(`- Memory folder: ${groupMemoryDir(ctx.sessionKey)}/ — the only place in memory this chat can save to; memory_list with it shows what is there.`);
    if (g.isPassive) {
      lines.push("- **Listen mode: passive.** You see every message. Reply only when directly addressed or genuinely useful; otherwise reply `NO_REPLY`.");
    } else {
      lines.push("- **Listen mode: mention-required.** Every message you receive explicitly tagged you; respond as in a DM.");
    }
    if (g.strictDelivery) {
      lines.push(`- **Strict delivery is on.** Your reply text in this chat is never delivered to anyone, including text you write between tool calls. The only way to speak here is send_message with mode \`direct\` and target \`${ctx.sessionKey}\`; end a turn that needs no message with \`NO_REPLY\`.`);
    }
  }
  return lines.join("\n");
}

const LINE_BREAKING_RE = /[\p{Cc}\u2028\u2029]+/gu;

/** Outside text on one prompt line: control characters and line breaks become a space. */
function oneLine(text: string): string {
  return neutralizeTomoEventTags(text).replace(LINE_BREAKING_RE, " ");
}

/** The `# RUNTIME` block: the model serving this session. */
export function renderRuntimeSection(modelDisplay: string): string {
  return `# RUNTIME\n- Current model: ${modelDisplay}\n- Treat this model value as authoritative.`;
}

/** The marker is always present, so the static part is always the prefix. */
export function assembleSystemPrompt(staticPrompt: string, dynamicSections: string[]): string[] {
  return [
    ...(staticPrompt ? [staticPrompt] : []),
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
    ...dynamicSections.filter(Boolean),
  ];
}

/** The blocks before the marker: the part shared across sessions. */
export function staticPromptBlocks(blocks: readonly string[]): string[] {
  const i = blocks.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
  return i === -1 ? [...blocks] : blocks.slice(0, i);
}

/** Use wherever one string is needed, so the marker never counts as content. */
export function flattenSystemPrompt(blocks: string | readonly string[]): string {
  if (typeof blocks === "string") return blocks;
  return blocks.filter((b) => b !== "" && b !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY).join("\n\n");
}
