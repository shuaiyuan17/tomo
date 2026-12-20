import { config, CONFIG_BACKUP_PATH, CONFIG_PATH } from "../config.js";
import { log } from "../logger.js";
import { editMcpServers, type McpConfigEdit, type McpConfigEditResult } from "../mcp/config-edit.js";
import { mcpSecretLiterals } from "../mcp/external-config.js";
import { MAX_MCP_TOOL_DESCRIPTION_CHARS, scrubMcpError, scrubMcpText, type McpConnection } from "../mcp/live-status.js";
import { McpLoginError, type McpLoginFailure, type McpOAuthManager } from "../mcp/oauth.js";
import { oauthLabel, type McpOAuthLabel } from "../mcp/status-merge.js";
import type { LiveSessionManager } from "./live-session-manager.js";
import type { RestartCoordinator } from "./restart-coordinator.js";
import type { SessionMcp } from "./session-mcp.js";

export interface McpWebAdminDeps {
  oauth: Pick<McpOAuthManager, "getServerStatuses" | "startLogin" | "completeAuthorizationFromChat">;
  /** Late-bound: the live-session manager is built after the OAuth manager. */
  liveMcp: () => Pick<SessionMcp, "readMcpStatuses" | "reconnectMcpServer">;
  liveSessions: () => Pick<LiveSessionManager, "hasTurnInFlight" | "readSkills">;
  ownerSessionKey: () => string | undefined;
  requestRestart: RestartCoordinator["requestRestart"];
}

/**
 * What the Study page may see and do about MCP servers: scrubbed connection
 * state, OAuth state and sign-in, `mcpServers` edits, the restart. Stateless;
 * never starts a session; failures are fixed kinds, never error text.
 */
export class McpWebAdmin {
  constructor(private readonly deps: McpWebAdminDeps) {}

  /** Read-only: SDK-reported MCP connection state of live sessions (web Study). */
  async readMcpStatuses(): Promise<Array<{ key: string; connections: McpConnection[] | null }>> {
    const statuses = await this.deps.liveMcp().readMcpStatuses();
    // The SDK's error text was scrubbed of credential-shaped values; also of
    // the configured header and env values, whatever their shape.
    const literals = mcpSecretLiterals(config.mcpServers ?? {});
    return statuses.map(({ key, connections }) => ({
      key,
      connections: connections?.map((c) => ({
        ...c,
        ...(c.error ? { error: scrubMcpError(c.error, literals) } : {}),
        ...(c.tools ? { tools: c.tools.map((tool) => tool.description
          ? { ...tool, description: scrubMcpText(tool.description, literals, MAX_MCP_TOOL_DESCRIPTION_CHARS) } : tool) } : {}),
      })) ?? null,
    }));
  }

  /**
   * Tomo's own OAuth state of the configured external servers (no secrets,
   * no error text), for the web Study to show beside the SDK's live state.
   */
  mcpOAuthStates(): Array<{ name: string; oauth: McpOAuthLabel }> {
    return this.deps.oauth.getServerStatuses(config.mcpServers ?? {}, new Set())
      .filter((status) => status.oauth)
      .map((status) => ({ name: status.name, oauth: oauthLabel(status) }));
  }

  /**
   * Start or reuse a server's OAuth sign-in for the web page, as `/mcp login`.
   * The callback lands on Tomo's 127.0.0.1 listener; another device pastes the
   * address it ended on (`completeLogin`).
   */
  async startLogin(serverName: string): Promise<{ url: string; reused: boolean } | { error: McpLoginFailure | "failed" }> {
    try {
      const login = await this.deps.oauth.startLogin(serverName, config.mcpServers ?? {});
      return { url: login.url, reused: login.reused };
    } catch (err) {
      if (err instanceof McpLoginError) return { error: err.kind };
      log.warn({ err, serverName }, "External MCP login from the web failed");
      return { error: "failed" };
    }
  }

  /** The address a browser on another device ended on after signing in (see `startLogin`). */
  async completeLogin(redirect: string): Promise<{ status: "completed" | "already-completed" | "not-matched" | "unknown-state" | "ambiguous" | "failed"; server?: string }> {
    const result = await this.deps.oauth.completeAuthorizationFromChat(redirect);
    // Our own classified reason (src/mcp/oauth-errors.ts); the page sends the owner to the log for it.
    if (result.status === "failed") log.warn({ server: result.serverName, reason: result.error.message }, "MCP sign-in pasted on the web failed");
    return { status: result.status, ...("serverName" in result ? { server: result.serverName } : {}) };
  }

  /** Add, toggle or remove a `mcpServers` entry (config.json.bak first); takes effect after a restart. */
  editConfig(edit: McpConfigEdit): McpConfigEditResult | { ok: false; error: "persist_failed" } {
    try {
      const result = editMcpServers(CONFIG_PATH, CONFIG_BACKUP_PATH, edit);
      if (result.ok) log.info({ op: edit.op, servers: result.names }, "mcpServers changed from the web page; takes effect after a restart");
      return result;
    } catch (err) {
      log.error({ err, op: edit.op }, "Could not write config.json for an MCP change from the web page");
      return { ok: false, error: "persist_failed" };
    }
  }

  /** Restart Tomo for `mcpServers` changes; refused while the owner's conversation runs a turn. */
  restart(): "restarting" | "busy" | "already-restarting" | "stopping" | "failed" {
    const key = this.deps.ownerSessionKey();
    if (key && this.deps.liveSessions().hasTurnInFlight(key)) return "busy";
    return this.deps.requestRestart(key ?? "", "The owner restarted Tomo from the web page so changes in config.json take effect.");
  }

  /**
   * Read-only: the skills the owner's live session has loaded (web Study).
   * `undefined` without one (never starts one), null when it did not answer.
   */
  readOwnerSkills(): ReturnType<LiveSessionManager["readSkills"]> {
    const key = this.deps.ownerSessionKey();
    return key ? this.deps.liveSessions().readSkills(key) : Promise.resolve(undefined);
  }

  /** An explicit reconnect of one MCP server on the owner's live session (web Study). */
  reconnectOwnerServer(serverName: string): Promise<"reconnected" | "failed" | "busy" | "no-live-session"> {
    const key = this.deps.ownerSessionKey();
    if (!key) return Promise.resolve("no-live-session");
    return this.deps.liveMcp().reconnectMcpServer(key, serverName);
  }
}
