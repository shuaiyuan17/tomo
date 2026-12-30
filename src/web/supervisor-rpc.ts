import type { WebChannel } from "../channels/web.js";
import type { McpTool } from "../mcp/live-status.js";
import { MAX_BUFFER_BYTES, WebError, type Rpc, type WebMcpLive, type WebMcpReconnectResult, type WebRestartResult, type WebSkillsLive } from "./protocol.js";
import type { WebSupervisorOptions } from "./supervisor.js";

/** Servers whose tools one `mcp-status` answer carries: bounds the answer with MAX_MCP_TOOLS per server. */
const MAX_MCP_TOOL_SERVERS = 64;

type Method = Rpc["method"];
type RpcOf<M extends Method> = Extract<Rpc, { method: M }>;
/** With `groups`, a group's task too (the owner's web view reads and writes those as the group's scope); with `projects`, a project's. */
const scope = (input: { groups?: true; projects?: true }) => ({ ...(input.groups ? { groups: true as const } : {}), ...(input.projects ? { projects: true as const } : {}) });
const unavailable = () => new WebError(503, "service_unavailable");

/**
 * One entry per RPC method: the type makes a new method in `rpcSchema` an
 * error here until it has one. `owner`: refused until an owner is set up (the
 * config writes, and what speaks for the owner's devices). The check of the
 * epoch is not listed: every method that carries one is held to it (answerRpc).
 */
const HANDLERS: { [M in Method]: { owner?: true; run(input: RpcOf<M>, channel: WebChannel, options: WebSupervisorOptions): unknown } } = {
  snapshot: { run: (input, channel) => {
    const result = { snapshot: channel.snapshot(), replay: input.cursor ? channel.events.after(input.cursor) : null };
    // An overflowing replay is a gap, not a reason to kill a healthy
    // child. Leave room for the IPC envelope around the snapshot.
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_BUFFER_BYTES - 1024) result.replay = null;
    return result;
  } },
  epoch: { run: (_input, channel) => channel.events.epoch },
  request: { run: (input, channel) => channel.request(input.requestId) },
  compact: { run: (_input, channel) => channel.requestCompact() },
  task: { run: (input, channel) => channel.task(input.sessionId, input.taskId, input.output, input.command ?? false) },
  "context-events": { run: (input, channel) => channel.contextEvents(input.sessionId) },
  "mcp-status": { run: (_input, channel, options) => mcpStatus(channel, options) },
  skills: { run: async (_input, _channel, options): Promise<WebSkillsLive> => {
    // Only "not wired" is "none": a null answer (asked, nothing came back) goes to the page as it is.
    const live = await options.skills?.();
    return live === undefined ? "none" : live;
  } },
  "mcp-reconnect": { owner: true, run: async (input, _channel, options): Promise<WebMcpReconnectResult> => {
    if (!options.mcpReconnect) throw unavailable();
    const outcome = await options.mcpReconnect(input.server);
    // Never under a running turn: the owner retries after the reply.
    if (outcome === "busy") throw new WebError(409, "session_busy");
    return { outcome };
  } },
  "mcp-login": { owner: true, run: (input, _channel, options) => {
    if (!options.mcpLogin) throw unavailable();
    return options.mcpLogin.start(input.server);
  } },
  "mcp-login-complete": { owner: true, run: (input, _channel, options) => {
    if (!options.mcpLogin) throw unavailable();
    return options.mcpLogin.complete(input.redirect);
  } },
  "mcp-edit": { owner: true, run: (input, _channel, options) => {
    if (!options.mcpEdit) throw unavailable();
    return options.mcpEdit(input.edit);
  } },
  "group-policies": { owner: true, run: (_input, _channel, options) => {
    if (!options.groupPolicyPage) throw unavailable();
    return options.groupPolicyPage.view();
  } },
  "group-policy-save": { owner: true, run: (input, _channel, options) => {
    if (!options.groupPolicyPage) throw unavailable();
    return options.groupPolicyPage.save(input.id, input.input);
  } },
  "group-policy-move": { owner: true, run: (input, _channel, options) => {
    if (!options.groupPolicyPage) throw unavailable();
    return options.groupPolicyPage.move(input.id, input.input);
  } },
  settings: { owner: true, run: (_input, _channel, options) => {
    if (!options.settings) throw unavailable();
    return options.settings.view();
  } },
  "setting-save": { owner: true, run: (input, _channel, options) => {
    if (!options.settings) throw unavailable();
    return options.settings.save(input.key, input.value, input.from);
  } },
  restart: { owner: true, run: (_input, _channel, options): WebRestartResult => {
    if (!options.restart) throw unavailable();
    const outcome = options.restart();
    if (outcome === "busy") throw new WebError(409, "session_busy");
    if (outcome === "stopping" || outcome === "failed") throw unavailable();
    return { outcome };
  } },
  usage: { run: (input, channel) => channel.usage(input.refresh) },
  stop: { run: (input, channel) => channel.stopOwnerTurn(input.sessionId) },
  "space-instructions": { run: (input, channel) => channel.spaceInstructions(input.sessionId) },
  "space-create": { run: (input, channel) => channel.createSpace(input.input.title, input.input.icon, input.input.coordinator) },
  "space-update": { run: (input, channel) => channel.updateSpace(input.sessionId, input.input) },
  "space-delete": { run: (input, channel) => channel.deleteSpace(input.sessionId) },
  "space-instructions-save": { run: (input, channel) => channel.saveSpaceInstructions(input.sessionId, input.input.text, input.input.rev) },
  "task-action": { run: (input, channel) => channel.taskAction(input.sessionId, input.taskId, input.action) },
  model: { run: (input, channel) => channel.model(input.sessionId) },
  voice: { run: (_input, channel) => channel.voiceSettings() },
  subsessions: { run: (input, channel, options) => { options.subsessionsViewed?.(); return channel.subsessionList(input.query, scope(input)); } },
  subsession: { run: (input, channel, options) => { options.subsessionsViewed?.(); return channel.subsession(input.id, scope(input)); } },
  "subsession-message": { run: (input, channel) => channel.messageSubsession(input.id, input.input, scope(input)) },
  "subsession-done": { run: (input, channel) => channel.markSubsessionDone(input.id, input.input, scope(input)) },
  "push-register": { owner: true, run: (input, channel) => channel.registerPushDevice(input.device) },
  "push-unregister": { owner: true, run: (input, channel) => channel.unregisterPushDevice(input.token) },
  presence: { owner: true, run: (input, channel) => channel.reportPresence(input.page, input.active) },
  home: { run: (_input, channel) => channel.home() },
  "home-snapshot": { run: (input, channel) => channel.homeSnapshot(input.snapshot) },
  "credential-submit": { run: (input, channel) => channel.submitCredential(input.id, input.input) },
  "permission-revoke": { run: (input, channel) => channel.revokePermission(input.grantId) },
  "permission-decide": { run: (input, channel) => channel.decidePermission(input.id, input.decision) },
  decisions: { run: (input, channel) => channel.decisionsFor(input.ids) },
  "decision-answer": { owner: true, run: (input, channel) => channel.answerDecision(input.id, input.input) },
  "takeover-accept": { owner: true, run: (input, channel) => channel.acceptTakeover(input.id, input.force === true) },
  "takeover-finish": { owner: true, run: (input, channel) => channel.finishTakeover(input.id, input.result, input.url, input.label) },
  "voice-language": { run: (input, channel) => channel.setVoiceLanguage(input.language) },
  "model-switch": { run: (input, channel) => channel.switchModel(input.sessionId, input.model, input.from) },
  dismiss: { run: (input, channel) => channel.resolveInterrupted(input.requestId, "dismissed") },
  message: { run: (input, channel) => channel.receive(input.input) },
};

/**
 * The daemon's answer to one RPC from the web process. A write checks the
 * epoch the page named (and the owner, for the config writes) here again, in
 * the daemon, whatever the web process checked before sending it: every
 * method that changes something carries the epoch, and one that carries it
 * is refused on another's.
 */
export async function answerRpc(channel: WebChannel, options: WebSupervisorOptions, input: Rpc): Promise<unknown> {
  if ("epoch" in input && input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
  const handler = HANDLERS[input.method];
  if (handler.owner && !channel.ownerId) throw new WebError(409, "owner_setup_required");
  // The entry under a method takes that method's input: the table's type pairs them, the lookup cannot say so.
  return (handler.run as (input: Rpc, channel: WebChannel, options: WebSupervisorOptions) => unknown)(input, channel, options);
}

/** The SDK-reported MCP connections of live sessions the browser may read, and each server's tools once (the first session that lists them). */
async function mcpStatus(channel: WebChannel, options: WebSupervisorOptions): Promise<WebMcpLive> {
  const live = await options.mcpStatus?.() ?? [];
  const tools = new Map<string, McpTool[]>();
  const sessions = live.flatMap((entry) => {
    const sessionId = channel.sessionIdFor(entry.key);
    if (!sessionId) return [];
    const connections = entry.connections?.map(({ tools: list, ...connection }) => {
      if (list?.length && !tools.has(connection.name) && tools.size < MAX_MCP_TOOL_SERVERS) tools.set(connection.name, list);
      return connection;
    }) ?? null;
    return [{ sessionId, connections }];
  });
  const loaded = options.mcpLoaded?.();
  return {
    sessions,
    oauth: options.mcpOAuth?.() ?? [],
    tools: [...tools].map(([server, list]) => ({ server, tools: list })),
    ...(loaded ? { loaded: loaded.fingerprints, missingEnv: loaded.missingEnv } : {}),
  };
}
