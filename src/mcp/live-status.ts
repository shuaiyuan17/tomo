import { scrubSecretValues } from "../redact.js";
import { MCP_LIVE_NAME_RE } from "./names.js";

export type McpConnectionState = "connected" | "failed" | "needs-auth" | "pending" | "disabled";
/** One tool a server offers, as the SDK reports it (text only, bounded). */
export interface McpTool { name: string; description?: string; readOnly?: boolean; destructive?: boolean }
export interface McpConnection {
  name: string;
  status: McpConnectionState;
  /** Why it failed: one line, credential-scrubbed, bounded. Only on `failed`. */
  error?: string;
  /** The tools of a connected server (bounded). */
  tools?: McpTool[];
  /** Where the definition came from, when the SDK says: `plugin` for a server a plugin ships. */
  source?: "plugin" | "sdk" | "config";
}

const STATES: ReadonlySet<string> = new Set<McpConnectionState>(["connected", "failed", "needs-auth", "pending", "disabled"]);

const TOOL_NAME_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
export const MAX_MCP_ERROR_CHARS = 240;
/**
 * What a status read keeps of an error before the daemon scrubs the
 * configured values out of it and cuts it to MAX_MCP_ERROR_CHARS
 * (Agent.readMcpStatuses). Longer, so no configured value is cut in half
 * before that scrub could recognise it.
 */
const MAX_MCP_RAW_ERROR_CHARS = 4000;
export const MAX_MCP_TOOLS = 100;
export const MAX_MCP_TOOL_DESCRIPTION_CHARS = 200;

/** One line, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s/?#"'<>]+)[^\s"'<>]*/gi;
/** A URL keeps only its scheme and host: a path, query or userinfo can carry a token. */
function hostsOnly(text: string): string {
  return text.replace(URL_RE, (_m, scheme: string, host: string) => `${scheme}${host}/…`);
}

/** Bounded, credential-shaped values scrubbed, whitespace kept (see MAX_MCP_RAW_ERROR_CHARS): a cut text ends in "…". */
function rawText(text: string, max: number, urls: boolean): string {
  const scrubbed = scrubSecretValues(urls ? hostsOnly(text) : text);
  return scrubbed.length > max ? `${scrubbed.slice(0, max)}…` : scrubbed;
}

/**
 * Text from a server made fit to show: the configured values (`literals`)
 * replaced as written and with their whitespace collapsed, the start of one
 * left at the end of a cut text, credential-shaped text, then one bounded
 * line. `urls`: keep only each URL's host (for an error).
 */
export function scrubMcpText(text: string, literals: readonly string[] = [], max = MAX_MCP_ERROR_CHARS, urls = false): string {
  const usable = literals.filter((literal) => literal.length >= 4);
  let out = text;
  for (const literal of usable) out = out.split(literal).join("***");
  out = out.replace(/\s+/g, " ").trim();
  for (const literal of usable) {
    const collapsed = literal.replace(/\s+/g, " ").trim();
    if (collapsed.length >= 4) out = out.split(collapsed).join("***");
  }
  if (out.endsWith("…")) {
    // The longest start of any configured value the text ends in goes.
    const tail = out.slice(0, -1);
    let longest = 0;
    // Each value as written and with its whitespace collapsed, as the tail now is.
    for (const literal of usable.flatMap((l) => [l, l.replace(/\s+/g, " ").trim()])) {
      for (let k = Math.min(literal.length - 1, tail.length); k > Math.max(longest, 3); k--) {
        if (tail.endsWith(literal.slice(0, k))) { longest = k; break; }
      }
    }
    if (longest) out = `${tail.slice(0, tail.length - longest)}***…`;
  }
  return oneLine(scrubSecretValues(urls ? hostsOnly(out) : out), max);
}

/** An SDK error made fit to show (scrubMcpText, URLs cut to their host). */
export function scrubMcpError(text: string, literals: readonly string[] = [], max = MAX_MCP_ERROR_CHARS): string {
  return scrubMcpText(text, literals, max, true);
}

function sanitizeTools(raw: unknown): McpTool[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tools = raw.slice(0, MAX_MCP_TOOLS).flatMap((item): McpTool[] => {
    if (!item || typeof item !== "object") return [];
    const { name, description, annotations } = item as { name?: unknown; description?: unknown; annotations?: unknown };
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) return [];
    const notes = annotations && typeof annotations === "object" ? annotations as { readOnly?: unknown; destructive?: unknown } : {};
    // Cut to one line and MAX_MCP_TOOL_DESCRIPTION_CHARS by the daemon, after it scrubs the configured values (Agent.readMcpStatuses).
    const text = typeof description === "string" ? rawText(description, MAX_MCP_RAW_ERROR_CHARS, false).trim() : "";
    return [{
      name,
      ...(text ? { description: text } : {}),
      ...(notes.readOnly === true ? { readOnly: true } : {}),
      ...(notes.destructive === true ? { destructive: true } : {}),
    }];
  });
  return tools;
}

/**
 * Bounded, validated connection rows from an SDK status list (the answer to
 * `mcpServerStatus()`, or a system/init message's `mcp_servers`). The name,
 * the state, a scrubbed one-line error, the tool names and descriptions, and
 * whether a plugin brought it. Never the server's config (URL, headers,
 * env): it can hold credentials. Null when the value is not a list at all.
 */
export function sanitizeMcpConnections(raw: unknown): McpConnection[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, 128).flatMap((item): McpConnection[] => {
    if (!item || typeof item !== "object") return [];
    const { name, status, error, tools, source } = item as { name?: unknown; status?: unknown; error?: unknown; tools?: unknown; source?: unknown };
    if (typeof name !== "string" || !MCP_LIVE_NAME_RE.test(name) || typeof status !== "string" || !STATES.has(status)) return [];
    const clean = status === "failed" && typeof error === "string" ? rawText(error, MAX_MCP_RAW_ERROR_CHARS, true).trim() : "";
    const toolList = status === "connected" ? sanitizeTools(tools) : undefined;
    const from = source === "plugin" || name.startsWith("plugin:") ? "plugin" : source === "sdk" ? "sdk" : undefined;
    return [{
      name,
      status: status as McpConnectionState,
      ...(clean ? { error: clean } : {}),
      ...(toolList ? { tools: toolList } : {}),
      ...(from ? { source: from } : {}),
    }];
  });
}

/** Only SDK-reported health is health. No probe or OAuth flow, and no
 * config crosses (see sanitizeMcpConnections). A hung query has at most one
 * outstanding request. */
export class McpLiveStatus {
  private pending?: Promise<McpConnection[] | null>;
  /** `alive` is checked again right before the SDK call: the session may close in between. */
  constructor(private readonly query: { mcpServerStatus?: () => Promise<unknown> }, private readonly alive: () => boolean = () => true) {}
  async read(timeoutMs = 1000): Promise<McpConnection[] | null> {
    if (!this.query.mcpServerStatus || !this.alive()) return null;
    this.pending ??= Promise.resolve().then(() => this.alive() ? this.query.mcpServerStatus!() : null).then(sanitizeMcpConnections)
      .catch(() => null).finally(() => { this.pending = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([this.pending, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
}
