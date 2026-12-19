import type { McpServerConfig, McpSetServersResult, Query } from "@anthropic-ai/claude-agent-sdk";
import { McpLiveStatus, type McpConnection } from "../mcp/live-status.js";
import type { SessionTooling } from "../runtime/session.js";
import { sanitizeSkillList, type SkillList } from "../workspace/skills-dir.js";

/**
 * A Claude live session's `tooling` capability (runtime/session.ts): what can
 * be read and changed about its MCP servers and skills while it runs. Each is
 * one control request on the session's `Query`; the reads are bounded, with
 * one request in flight. No turn state: the session's turn machinery never
 * touches this, and this never touches a turn.
 */
export class QueryTooling implements SessionTooling {
  constructor(private readonly q: Query, private readonly isAlive: () => boolean) {}

  private mcpLiveStatus?: McpLiveStatus;
  /** SDK-reported MCP connection state (bounded, one request in flight); null when unknown. */
  readMcpStatus(): Promise<McpConnection[] | null> {
    if (!this.isAlive()) return Promise.resolve(null);
    return (this.mcpLiveStatus ??= new McpLiveStatus(this.q, this.isAlive)).read();
  }

  private skillsRead?: Promise<SkillList | null>;
  /**
   * The skills this session has loaded (the SDK's `supportedCommands()`,
   * sanitized: Claude Code's own commands left out). Bounded like the MCP
   * read: one request in flight, null when it does not answer in time, the
   * session is closed, or the Query lacks the method. The SDK declares it;
   * the runtime check is for an older SDK and for test fakes that leave it out.
   */
  async readSkills(timeoutMs = 1000): Promise<SkillList | null> {
    const runtimeQuery = this.q;
    if (!this.isAlive() || typeof runtimeQuery.supportedCommands !== "function") return null;
    this.skillsRead ??= Promise.resolve().then(() => this.isAlive() ? runtimeQuery.supportedCommands.call(this.q) : null).then(sanitizeSkillList)
      .catch(() => null).finally(() => { this.skillsRead = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([this.skillsRead, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }

  /**
   * Ask the CLI to read the skills folder again (the SDK's `reloadSkills()`).
   * False when the Query lacks the method (an older SDK, a test fake);
   * rejects when the reload fails.
   * Only between turns: the caller holds the session (live-session-manager).
   */
  async reloadSkills(): Promise<boolean> {
    const runtimeQuery = this.q;
    if (!this.isAlive()) throw new Error("Session is closed");
    if (typeof runtimeQuery.reloadSkills !== "function") return false;
    await runtimeQuery.reloadSkills.call(this.q);
    return true;
  }

  /**
   * Reconnect one MCP server of this session (the SDK's `reconnectMcpServer`).
   * Rejects when the SDK refuses or the reconnect fails, and when the Query
   * lacks the method (an older SDK, a test fake).
   */
  async reconnectMcpServer(serverName: string): Promise<void> {
    const runtimeQuery = this.q;
    if (!this.isAlive()) throw new Error("Session is closed");
    if (typeof runtimeQuery.reconnectMcpServer !== "function") throw new Error("this SDK cannot reconnect an MCP server");
    await runtimeQuery.reconnectMcpServer.call(this.q, serverName);
  }

  /** Replace the live query's complete dynamic MCP set; null when the Query
   *  lacks the method (an older SDK, a test fake). */
  async setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult | null> {
    const runtimeQuery = this.q;
    if (typeof runtimeQuery.setMcpServers !== "function") return null;
    return runtimeQuery.setMcpServers.call(this.q, servers);
  }
}
