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

/**
 * An SDK error made fit to show: credentials scrubbed (broker values and
 * credential-shaped text), a URL's userinfo and query dropped (tokens ride
 * there), then one bounded line.
 */
export function scrubMcpError(text: string, literals: readonly string[] = [], max = MAX_MCP_ERROR_CHARS): string {
  let out = text;
  for (const literal of literals) {
    if (literal.length >= 4) out = out.split(literal).join("***");
  }
  // A text cut short earlier (see MAX_MCP_RAW_ERROR_CHARS) may end in the start of one.
  const tail = out.endsWith("…") ? out.slice(0, -1) : out;
  for (const literal of literals) {
    for (let k = Math.min(literal.length - 1, tail.length); k >= 4; k--) {
      if (tail.endsWith(literal.slice(0, k))) { out = `${tail.slice(0, tail.length - k)}***…`; break; }
    }
  }
  // A URL keeps only its scheme and host: a path, query or userinfo can carry a token.
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@"'<>]*@)?([^\s/?#"'<>]+)[^\s"'<>]*/gi, (_m, scheme: string, host: string) => `${scheme}${host}/…`);
  return oneLine(scrubSecretValues(out), max);
}

function sanitizeTools(raw: unknown): McpTool[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tools = raw.slice(0, MAX_MCP_TOOLS).flatMap((item): McpTool[] => {
    if (!item || typeof item !== "object") return [];
    const { name, description, annotations } = item as { name?: unknown; description?: unknown; annotations?: unknown };
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) return [];
    const notes = annotations && typeof annotations === "object" ? annotations as { readOnly?: unknown; destructive?: unknown } : {};
    const text = typeof description === "string" ? oneLine(description, MAX_MCP_TOOL_DESCRIPTION_CHARS) : "";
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
    const clean = status === "failed" && typeof error === "string" ? scrubMcpError(error, [], MAX_MCP_RAW_ERROR_CHARS) : "";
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
