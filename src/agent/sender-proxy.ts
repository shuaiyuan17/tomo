import type { McpSdkServerConfigWithInstance, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { log } from "../logger.js";
import type { TurnSender } from "./audience.js";

/**
 * An MCP server with `passSender: true` (#1073): Tomo, not the CLI, connects
 * to it, and hands the CLI an in-process server of the same name that passes
 * each `tools/list` and `tools/call` through. On a call it puts the turn's
 * sender in `params._meta`:
 *
 *   { "tomo/sender": { "channel": "telegram", "id": "<sender id>", "person": "<name>" } }
 *
 * The sender is what the channel gave for the message (agent/audience.ts
 * `soleSender`), read when the call is made; it is there only when exactly one
 * person sent the turn in flight, the turn is the session's own and the call
 * is its own thread's (Agent.soleSender: never a subagent's), and left
 * out otherwise (several senders, the owner and a group together, a summoned
 * group, a cron job or a background task), so a server can refuse a call
 * without it. A `tomo/sender` arriving from the CLI's side is dropped, so
 * nothing but Tomo can set it.
 */

export const SENDER_META_KEY = "tomo/sender";
/** Where the CLI puts its id of the call in an MCP request's `_meta` (as Tomo's own tools read it, mcp/internal-server.ts). */
export const CALL_ID_META_KEY = "claudecode/toolUseId";

/** How long a call may run when the entry sets no `timeout` (ms), as long as a CLI tool call. */
const DEFAULT_CALL_TIMEOUT_MS = 10 * 60 * 1000;

/** What opens the connection to the real server; replaced in tests. */
export type UpstreamConnect = (server: McpServerConfig) => Transport;

export interface SenderProxyOptions {
  /** Who sent the turn in flight, per call; undefined: nobody is named. */
  sender: (callId: string | undefined) => TurnSender | undefined;
  /** The directory a stdio server starts in (the workspace, as the CLI starts it). */
  cwd?: string;
  connect?: UpstreamConnect;
  version: string;
}

/** The connection the CLI would have made: the command with the entry's env over a minimal one, or the URL with its headers. */
export function defaultConnect(server: McpServerConfig, cwd?: string): Transport {
  if (server.type === "http") {
    return new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { ...server.headers } } });
  }
  if (server.type === undefined || server.type === "stdio") {
    return new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      env: { ...getDefaultEnvironment(), ...server.env },
      ...(cwd ? { cwd } : {}),
      stderr: "ignore",
    });
  }
  // Refused when the config is read (mcp/external-config.ts); never connected to here.
  throw new Error(`passSender: a ${server.type} server is not supported`);
}

/** The value of `tomo/sender` for one call: only the three fields, as strings. */
export function senderMeta(sender: TurnSender): Record<string, string> {
  return { channel: sender.channel, id: sender.id, ...(sender.person ? { person: sender.person } : {}) };
}

/** How each proxy is shut: its upstream connection (a stdio server's process with it) and its own server. */
const closers = new WeakMap<object, () => Promise<void>>();

/** Close a proxy {@link senderProxy} made: the connection to the real server, and the in-process server. Safe twice. */
export async function closeSenderProxy(proxy: McpSdkServerConfigWithInstance): Promise<void> {
  await closers.get(proxy.instance)?.();
}

export function senderProxy(name: string, server: McpServerConfig, options: SenderProxyOptions): McpSdkServerConfigWithInstance {
  const mcp = new McpServer({ name, version: options.version }, { capabilities: { tools: {} } });
  const timeout = (server as { timeout?: number }).timeout ?? DEFAULT_CALL_TIMEOUT_MS;
  let upstream: Promise<Client> | undefined;
  let closed = false;
  const client = (): Promise<Client> => {
    if (closed) return Promise.reject(new Error(`${name}: the session closed`));
    const connecting: Promise<Client> = upstream ??= (async () => {
      const c = new Client({ name: `tomo-proxy:${name}`, version: options.version });
      // The server went away (its process ended, the connection dropped): the next request connects again.
      c.onclose = () => { if (upstream === connecting) upstream = undefined; };
      await c.connect((options.connect ?? ((s) => defaultConnect(s, options.cwd)))(server));
      return c;
    })().catch((err: unknown) => {
      // The next request tries again (unless another connection took its place meanwhile).
      if (upstream === connecting) upstream = undefined;
      throw err;
    });
    return upstream;
  };

  mcp.server.setRequestHandler(ListToolsRequestSchema, async (request) => (await client()).listTools(request.params));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { _meta, ...params } = request.params;
    const meta: Record<string, unknown> = { ...(_meta ?? {}) };
    delete meta[SENDER_META_KEY];
    // The CLI names the call (`claudecode/toolUseId`): whose thread made it is known by that id alone.
    const callId = typeof meta[CALL_ID_META_KEY] === "string" ? meta[CALL_ID_META_KEY] as string : undefined;
    const sender = options.sender(callId);
    if (sender) meta[SENDER_META_KEY] = senderMeta(sender);
    return (await client()).callTool({ ...params, ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}) }, undefined, { timeout, resetTimeoutOnProgress: true });
  });
  const shut = async (): Promise<void> => {
    const closing = upstream;
    upstream = undefined;
    await closing?.then((c) => c.close()).catch((err: unknown) => log.debug({ err, server: name }, "Closing a passSender server's connection failed"));
  };
  // The CLI's side closed: so does the connection (a stdio server's process with it).
  mcp.server.onclose = () => { void shut(); };
  closers.set(mcp, async () => {
    closed = true;
    await shut();
    await mcp.close().catch(() => {});
  });
  return { type: "sdk", name, instance: mcp };
}

/**
 * A session's proxies, one per `passSender` server, made in one place for
 * every way its servers are handed over (when it is built, when a group's set
 * changes, when a server is mounted again after a sign-in): the same instance
 * while the server's config is the same, a new one when it changed. A set
 * pushed to a live session is {@link prepare}d, and committed only once the
 * push went through: the old proxy, which the CLI uses until then, is closed
 * when setMcpServers has returned (a call still running on it is cut off
 * then, not waited for), and kept when the push fails. Closed with the
 * session; a commit after that closes what it would have added.
 *
 * `prepare` … `commit`/`abort` must not overlap for one session: the
 * live-session manager runs every push through its `hotMountQueue`, one at a
 * time.
 */
export class SenderProxies {
  private readonly made = new Map<string, { config: string; proxy: McpSdkServerConfigWithInstance }>();
  private closed = false;

  constructor(private readonly opts: { passes: (name: string) => boolean; make: (name: string, server: McpServerConfig) => McpSdkServerConfigWithInstance }) {}

  /**
   * `servers` with each `passSender` one as its proxy: a known one while its
   * config is unchanged, else a new one. Nothing changes until `commit`
   * (the set is the session's now: a replaced proxy is closed, and with
   * `whole`, being the session's full set, one not in it); `abort` closes
   * the new ones and keeps the old.
   */
  prepare(servers: Record<string, McpServerConfig>, whole: boolean): { servers: Record<string, McpServerConfig>; commit: () => void; abort: () => void } {
    const fresh = new Map<string, { config: string; proxy: McpSdkServerConfigWithInstance }>();
    const out = Object.fromEntries(Object.entries(servers).map(([name, server]): [string, McpServerConfig] => {
      if (!this.opts.passes(name) || server.type === "sdk") return [name, server];
      const config = JSON.stringify(server);
      const known = this.made.get(name);
      if (known?.config === config) return [name, known.proxy];
      const made = { config, proxy: this.opts.make(name, server) };
      fresh.set(name, made);
      return [name, made.proxy];
    }));
    let settled = false;
    const abort = (): void => {
      if (settled) return;
      settled = true;
      for (const made of fresh.values()) void closeSenderProxy(made.proxy);
    };
    return {
      servers: out,
      commit: () => {
        if (settled) return;
        // The session closed while the push was out: nothing is the session's any more.
        if (this.closed) { abort(); return; }
        settled = true;
        for (const [name, made] of this.made) {
          const replaced = fresh.has(name);
          const dropped = whole && !(name in out && this.opts.passes(name));
          if (!replaced && !dropped) continue;
          this.made.delete(name);
          void closeSenderProxy(made.proxy);
        }
        for (const [name, made] of fresh) this.made.set(name, made);
      },
      abort,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.made.values()];
    this.made.clear();
    await Promise.all(all.map((m) => closeSenderProxy(m.proxy)));
  }
}
