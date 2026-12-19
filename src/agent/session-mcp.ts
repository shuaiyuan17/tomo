import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../config.js";
import { errorMessage } from "../error-text.js";
import { log } from "../logger.js";
import type { McpConnection } from "../mcp/live-status.js";
import { TOMO_INTERNAL_MCP_NAME } from "../mcp/internal-server.js";
import type { RuntimeSession, ToolServersUpdate } from "../runtime/session.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import { getCurrentVersion } from "../version.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";
import { McpHealthMonitor, MCP_PRE_TURN_WAIT_MS } from "./mcp-health.js";
import { SenderProxies, senderProxy } from "./sender-proxy.js";
import { withTimeout } from "./with-timeout.js";

const MCP_MANUAL_RECONNECT_WAIT_MS = 20_000;

type McpDeps = Pick<LiveSessionManagerDeps,
  "buildExternalMcpServers" | "groupMcpServers" | "soleSender" | "notifyOwner" | "recordMcpServerStates">;

interface PreparedMcp {
  groupMcp: string | undefined;
  proxies: SenderProxies;
  external: Record<string, McpServerConfig>;
}

interface SessionHost {
  liveSessions: ReadonlyMap<string, RuntimeSession>;
  liveSessionCreates: ReadonlyMap<string, Promise<RuntimeSession>>;
  hasTurnInFlight(key: string): boolean;
  stopping(): boolean;
}

function sameServerConfig(a: McpServerConfig | undefined, b: McpServerConfig): boolean {
  if (a === b) return true;
  if (!a) return false;
  // An in-process server is the same only as itself (its instance does not stringify).
  if (a.type === "sdk" || b.type === "sdk") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export class SessionMcp {
  private externalMcpServersBySession = new Map<string, ReadonlySet<string>>();
  private mcpServerConfigsBySession = new Map<string, Record<string, McpServerConfig>>();
  /** Each session's `passSender` proxies (sender-proxy.ts): what it is handed, built and pushed again alike, closed with it. */
  private senderProxiesBySession = new Map<RuntimeSession, SenderProxies>();
  private hotMountQueue: Promise<void> = Promise.resolve();
  /** The servers a group's session was last given (`groupMcpServers`), by session: compared before each of its turns. */
  private groupMcpGiven = new WeakMap<RuntimeSession, string>();
  /** SDK-reported MCP health: lifecycle logs, pre-turn reconnect, owner notice. */
  private readonly mcpHealth: McpHealthMonitor;
  /** Keys held by an explicit MCP reconnect: a turn waits (bounded) for it to finish. */
  private mcpReservations = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: McpDeps, private readonly host: SessionHost) {
    this.mcpHealth = new McpHealthMonitor({
      notifyOwner: async (text) => (await this.deps.notifyOwner?.(text)) === true,
      ...(deps.recordMcpServerStates ? { onServerStates: (servers) => deps.recordMcpServerStates?.(servers) === true } : {}),
    });
  }

  isReconnecting(key: string): boolean {
    return this.mcpReservations.has(key);
  }

  async prepare(key: string): Promise<PreparedMcp> {
    const groupMcp = JSON.stringify(this.deps.groupMcpServers?.(key));
    const proxies = this.newSenderProxies(key);
    const prepared = proxies.prepare(await this.deps.buildExternalMcpServers(key), true);
    prepared.commit();
    return { groupMcp, proxies, external: prepared.servers };
  }

  published(key: string, session: RuntimeSession, prepared: PreparedMcp, internal: McpServerConfig): void {
    const { proxies, groupMcp, external } = prepared;
    this.senderProxiesBySession.set(session, proxies);
    this.externalMcpServersBySession.set(key, new Set(Object.keys(external)));
    if (groupMcp !== undefined) this.groupMcpGiven.set(session, groupMcp);
    this.mcpServerConfigsBySession.set(key, { ...external, [TOMO_INTERNAL_MCP_NAME]: internal });
  }

  sessionClosed(key: string, session: RuntimeSession, replacement?: RuntimeSession): void {
    this.mcpHealth.sessionClosed(key);
    if (session !== replacement) this.closeSenderProxiesOf(session);
    this.externalMcpServersBySession.delete(key);
    this.mcpServerConfigsBySession.delete(key);
  }

  async drain(timeoutMs: number): Promise<void> {
    if (!await withTimeout(this.hotMountQueue, timeoutMs)) {
      log.warn("Timed out draining the external MCP hot-mount queue during shutdown");
    }
  }

  /**
   * SDK-reported MCP connection state of up to 32 live sessions (web Study).
   * Never creates a session or probes a server. Each answer also feeds the
   * health monitor, which only logs state changes (it never reconnects from a read).
   */
  async readMcpStatuses(): Promise<Array<{ key: string; connections: McpConnection[] | null }>> {
    const sessions = [...this.host.liveSessions].filter(([, session]) => session.isAlive()).slice(0, 32);
    return Promise.all(sessions.map(async ([key, session]) => {
      // No tooling: the state is unknown, as for a session that did not answer.
      const connections = await (session.tooling?.readMcpStatus() ?? null);
      this.observeMcpStatus(key, session, connections, "status-read");
      return { key, connections };
    }));
  }

  /**
   * One key's SDK-reported MCP connections: `undefined` when the key has no
   * live session (never creates one), `null` when it did not answer.
   */
  async readMcpStatus(key: string): Promise<McpConnection[] | null | undefined> {
    const session = this.host.liveSessions.get(key);
    if (!session?.isAlive()) return undefined;
    const connections = await (session.tooling?.readMcpStatus() ?? null);
    this.observeMcpStatus(key, session, connections, "status-read");
    return connections;
  }

  /**
   * Hand a status answer to the health monitor (logging only) if `session`
   * is still the key's live session: a stale answer must not speak for its
   * replacement.
   */
  observeMcpStatus(key: string, session: RuntimeSession, connections: McpConnection[] | null, trigger: string): void {
    if (!this.isCurrent(key, session)) return;
    this.mcpHealth.observe(key, connections, trigger);
  }

  /**
   * An explicit reconnect of one server on the key's live session (never
   * creates one). Only while no turn runs or is on its way: the session is
   * then reserved, and a turn that arrives waits for the reconnect (bounded
   * like the pre-turn one).
   */
  async reconnectMcpServer(key: string, server: string): Promise<"reconnected" | "failed" | "busy" | "no-live-session"> {
    const session = this.host.liveSessions.get(key);
    if (!session?.isAlive()) return "no-live-session";
    // No tooling: this session can reconnect nothing, so it is not reserved
    // for an attempt that could only fail ("busy" would say: try again).
    if (!session.tooling) return "failed";
    if (this.host.hasTurnInFlight(key) || this.mcpReservations.has(key)) return "busy";
    // Re-checked after waiting on another reconnect of the server: the session
    // must still be ours (reserved, idle, current), or we give up. Only
    // called after an await, so `reservation` below is set by then.
    const stillAllowed = () => this.mcpReservations.get(key) === reservation && this.host.liveSessions.get(key) === session
      && session.isAlive() && !session.isBusy();
    const run = this.mcpHealth.reconnectNow(key, server, (name) => this.reconnectOn(key, session, name), stillAllowed);
    const reservation: Promise<unknown> = run.finally(() => { if (this.mcpReservations.get(key) === reservation) this.mcpReservations.delete(key); });
    this.mcpReservations.set(key, reservation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([run, new Promise<"failed">((resolve) => { timer = setTimeout(() => resolve("failed"), MCP_MANUAL_RECONNECT_WAIT_MS); })])
      .finally(() => clearTimeout(timer));
    return outcome;
  }

  /** Reconnect `server` on exactly `session`, if it is still the key's live session. */
  private async reconnectOn(key: string, session: RuntimeSession, server: string): Promise<void> {
    if (!this.isCurrent(key, session)) throw new Error("session replaced");
    // As LiveSession on an SDK without the call: the reconnect fails.
    const tooling = session.tooling;
    if (!tooling) throw new Error("this session cannot reconnect an MCP server");
    await tooling.reconnectMcpServer(server);
  }

  /**
   * Before a turn, holding the session: wait out an explicit reconnect, then
   * read the MCP state and let the monitor reconnect failed servers — all
   * bounded (MCP_PRE_TURN_WAIT_MS) so a hung SDK call cannot hold the turn.
   * Skipped on a session's first turn (its CLI may still be starting; the
   * read would only time out). Never throws.
   */
  async beforeTurn(key: string, session: RuntimeSession): Promise<void> {
    try {
      const reservation = this.mcpReservations.get(key);
      if (reservation && !await withTimeout(reservation, MCP_PRE_TURN_WAIT_MS)) {
        // The turn goes ahead: the reservation is no longer the reconnect's,
        // so one still queued behind another session's gives up (busy).
        if (this.mcpReservations.get(key) === reservation) this.mcpReservations.delete(key);
        log.warn({ key }, "Explicit MCP reconnect still running; starting the turn anyway");
      }
      // No tooling: there is no state to read and nothing to reconnect.
      const tooling = session.tooling;
      if (!tooling || session.lastResult === null || !this.isCurrent(key, session)) return;
      await this.syncGroupMcp(key, session);
      if (!this.isCurrent(key, session)) return;
      const connections = await tooling.readMcpStatus();
      if (!this.isCurrent(key, session)) return;
      await this.mcpHealth.beforeTurn(key, connections, (server) => this.reconnectOn(key, session, server));
    } catch (err) {
      log.warn({ key, err }, "Pre-turn MCP check failed; starting the turn anyway");
    }
  }

  /** A new set of `passSender` proxies for a session of `key`, each naming the turn's sender by the call (Agent.soleSender). */
  private newSenderProxies(key: string): SenderProxies {
    return new SenderProxies({
      passes: (name) => config.mcpServers?.[name]?.passSender === true,
      make: (name, server) => senderProxy(name, server, {
        sender: (callId) => this.deps.soleSender?.(key, callId),
        cwd: config.workspaceDir,
        version: getCurrentVersion(),
      }),
    });
  }

  /** Close a session's passSender proxies and forget them. */
  private closeSenderProxiesOf(session: RuntimeSession): void {
    void this.senderProxiesBySession.get(session)?.close();
    this.senderProxiesBySession.delete(session);
  }

  /** The live session's proxies (a set made now if it has none, as for a session built before them). */
  private senderProxiesOf(key: string, session: RuntimeSession): SenderProxies {
    let proxies = this.senderProxiesBySession.get(session);
    if (!proxies) this.senderProxiesBySession.set(session, proxies = this.newSenderProxies(key));
    return proxies;
  }

  /**
   * Before a group's turn: when the owner opened or closed an MCP server for
   * the group since its session got its servers, give it the new set. What a
   * group may call is decided on the call, so this is only about what the
   * model sees; a failure is logged and tried again before the next turn.
   */
  private async syncGroupMcp(key: string, session: RuntimeSession): Promise<void> {
    const wanted = JSON.stringify(this.deps.groupMcpServers?.(key));
    if (wanted === undefined || this.groupMcpGiven.get(session) === wanted) return;
    const operation = this.hotMountQueue.then(async () => {
      const raw = await this.deps.buildExternalMcpServers(key);
      const internal = this.mcpServerConfigsBySession.get(key)?.[TOMO_INTERNAL_MCP_NAME];
      if (!internal || this.host.stopping() || !this.isCurrent(key, session)) return;
      const prepared = this.senderProxiesOf(key, session).prepare(raw, true);
      const servers = prepared.servers;
      const result = await this.pushPrepared(key, session, prepared, { ...servers, [TOMO_INTERNAL_MCP_NAME]: internal });
      if (result === "replaced" || !this.isCurrent(key, session)) return;
      this.groupMcpGiven.set(session, wanted);
      log.info({ key, servers: Object.keys(servers), ...(result === "unsupported" ? { unsupported: true } : { errors: result.errors }) }, "The MCP servers open to this group changed; its session was given the new set");
    });
    this.hotMountQueue = operation.catch((err) => { log.warn({ key, err }, "Could not change a group session's MCP servers; tried again before its next turn"); });
    if (!await withTimeout(this.hotMountQueue, MCP_PRE_TURN_WAIT_MS)) log.warn({ key }, "Changing a group session's MCP servers is taking long; starting the turn anyway");
  }

  mountedExternalMcpServers(key: string): ReadonlySet<string> {
    return this.externalMcpServersBySession.get(key) ?? new Set();
  }

  /**
   * Add an authenticated external server to every live session that missed it
   * at spawn time, AND replace it in sessions that are already serving it with
   * a stale token — a completed `/mcp login` or a background refresh reaches a
   * running session only through here. Calls are serialized because
   * setMcpServers replaces the complete dynamic set: two simultaneous token
   * completions must compose, rather than racing and removing one another.
   */
  hotMountExternalMcpServer(serverName: string, server: McpServerConfig): Promise<void> {
    // Shutdown has already closed every session and cleared the maps; a mount
    // enqueued now would run against a dead session and could only add work
    // to a process on its way out.
    if (this.host.stopping()) {
      log.info({ serverName }, "Ignoring an external MCP hot-mount during shutdown");
      return Promise.resolve();
    }
    const operation = this.hotMountQueue.then(() => this.applyExternalMcpHotMount(serverName, server));
    this.hotMountQueue = operation.catch((err) => {
      log.warn({ serverName, err }, "External MCP hot-mount failed; a later session will retry");
    });
    return operation;
  }

  private async applyExternalMcpHotMount(serverName: string, server: McpServerConfig): Promise<void> {
    // Re-checked here as well as at admission: a mount queued before shutdown
    // can reach the front of the queue after it.
    if (this.host.stopping()) return;
    // If auth won the race just after a zero-wait build omitted the server,
    // allow those already-started creations to publish their LiveSession
    // before taking the target snapshot. The OAuth notification is detached
    // from its build promise, so this cannot deadlock session creation.
    const creating = [...this.host.liveSessionCreates.values()];
    if (creating.length > 0) await Promise.allSettled(creating);

    let mounted = 0;
    let unsupported = 0;
    const failures: Array<{ key: string; error: string }> = [];

    for (const [key, session] of [...this.host.liveSessions]) {
      // A sub-session runs with no external MCP server (see sdk-options.ts),
      // and a login or token refresh while it is live must not add one.
      if (isTaskSessionKey(key)) continue;
      // Nor one a group was not given.
      if (this.deps.groupMcpServers?.(key)?.includes(serverName) === false) continue;
      if (!session.isAlive()) continue;
      const current = this.mcpServerConfigsBySession.get(key);
      if (!current) continue;
      const mountedHere = this.externalMcpServersBySession.get(key)?.has(serverName) ?? false;
      const prepared = this.senderProxiesOf(key, session).prepare({ [serverName]: server }, false);
      const pushed = prepared.servers[serverName]!;
      // Already serving this exact config — a duplicate notification, not a
      // new credential. Anything else (in particular a re-authenticated
      // server whose only change is its Authorization header) MUST go
      // through, or the session keeps using the token that just expired.
      if (mountedHere && sameServerConfig(current[serverName], pushed)) { prepared.abort(); continue; }

      try {
        // The CLI replaces changed credentials in a single call, so tools stay visible.
        const result = await this.pushPrepared(key, session, prepared, { ...current, [serverName]: pushed });
        if (result === "replaced" || !this.isCurrent(key, session)) continue;
        if (result === "unsupported") {
          unsupported++;
          continue;
        }

        if (!result.errors[serverName] && !result.removed.includes(serverName)) {
          const mountedNames = new Set(this.externalMcpServersBySession.get(key) ?? []);
          mountedNames.add(serverName);
          this.externalMcpServersBySession.set(key, mountedNames);
          mounted++;
        } else {
          failures.push({ key, error: result.errors[serverName] ?? "server was removed" });
        }
      } catch (err) {
        failures.push({ key, error: errorMessage(err) });
      }
    }

    if (mounted > 0) {
      log.info({ serverName, sessions: mounted }, "External MCP server hot-mounted into live sessions");
    }
    if (unsupported > 0) {
      log.warn(
        { serverName, sessions: unsupported },
        "Agent SDK does not support live MCP updates; a later session will mount the server",
      );
    }
    if (failures.length > 0) {
      log.warn(
        { serverName, failures },
        "External MCP hot-mount failed for live sessions; a later session will retry",
      );
    }
  }

  private isCurrent(key: string, session: RuntimeSession): boolean {
    return this.host.liveSessions.get(key) === session && session.isAlive();
  }

  private async pushPrepared(
    key: string,
    session: RuntimeSession,
    prepared: ReturnType<SenderProxies["prepare"]>,
    desired: Record<string, McpServerConfig>,
  ) {
    let result;
    try {
      result = await this.pushMcpServers(key, session, desired);
    } catch (err) {
      prepared.abort();
      throw err;
    }
    // The session can retire between recording the SDK result and resuming here.
    if (typeof result === "object" && this.isCurrent(key, session)) prepared.commit();
    else prepared.abort();
    return result;
  }

  /**
   * Push a COMPLETE MCP map to one live session and reconcile the mounted-name
   * bookkeeping from what the runtime reports. `"unsupported"` means the SDK
   * has no live-update capability; `"replaced"` means the session was swapped
   * out or closed while the call was in flight, so its result must be
   * discarded. Closed counts too: a closing entry stays in the map until its
   * CLI has exited, and its state was already cleared.
   */
  private async pushMcpServers(
    key: string,
    session: RuntimeSession,
    desired: Record<string, McpServerConfig>,
  ): Promise<ToolServersUpdate | "unsupported" | "replaced"> {
    // No tooling is "unsupported" below, as an SDK without live MCP updates.
    const result = await (session.tooling?.setMcpServers(desired) ?? null);
    if (!this.isCurrent(key, session)) return "replaced";
    if (!result) return "unsupported";

    this.mcpServerConfigsBySession.set(key, desired);
    const mountedNames = new Set(this.externalMcpServersBySession.get(key) ?? []);
    // Dropped by omission: a name absent from the pushed map is gone whether
    // or not the runtime bothered to list it under `removed`.
    for (const name of mountedNames) if (!(name in desired)) mountedNames.delete(name);
    for (const name of result.removed) mountedNames.delete(name);
    for (const name of result.added) {
      if (name !== TOMO_INTERNAL_MCP_NAME && !result.errors[name]) mountedNames.add(name);
    }
    for (const name of Object.keys(result.errors)) mountedNames.delete(name);
    this.externalMcpServersBySession.set(key, mountedNames);
    return result;
  }
}
