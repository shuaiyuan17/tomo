import type { WebChannel } from "../channels/web.js";
import type { McpTool } from "../mcp/live-status.js";
import { MAX_BUFFER_BYTES, WebError, type Rpc, type WebMcpLive, type WebMcpReconnectResult, type WebRestartResult, type WebSkillsLive } from "./protocol.js";
import type { WebSupervisorOptions } from "./supervisor.js";

/** Servers whose tools one `mcp-status` answer carries: bounds the answer with MAX_MCP_TOOLS per server. */
const MAX_MCP_TOOL_SERVERS = 64;

/**
 * The daemon's answer to one RPC from the web process. A write checks the
 * epoch the page named (and the owner, for the config writes) here again, in
 * the daemon, whatever the web process checked before sending it.
 */
export async function answerRpc(channel: WebChannel, options: WebSupervisorOptions, input: Rpc): Promise<unknown> {
  if (input.method === "snapshot") {
    const result = { snapshot: channel.snapshot(), replay: input.cursor ? channel.events.after(input.cursor) : null };
    // An overflowing replay is a gap, not a reason to kill a healthy
    // child. Leave room for the IPC envelope around the snapshot.
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_BUFFER_BYTES - 1024) result.replay = null;
    return result;
  }
  if (input.method === "epoch") return channel.events.epoch;
  if (input.method === "request") return channel.request(input.requestId);
  if (input.method === "compact") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.requestCompact();
  }
  if (input.method === "task") return channel.task(input.sessionId, input.taskId, input.output, input.command ?? false);
  if (input.method === "context-events") return channel.contextEvents(input.sessionId);
  if (input.method === "mcp-status") return mcpStatus(channel, options);
  if (input.method === "skills") {
    const live = await options.skills?.();
    const result: WebSkillsLive = live === undefined ? "none" : live;
    return result;
  }
  if (input.method === "mcp-reconnect") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.mcpReconnect) throw new WebError(503, "service_unavailable");
    const outcome = await options.mcpReconnect(input.server);
    // Never under a running turn: the owner retries after the reply.
    if (outcome === "busy") throw new WebError(409, "session_busy");
    const result: WebMcpReconnectResult = { outcome };
    return result;
  }
  if (input.method === "mcp-login" || input.method === "mcp-login-complete") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.mcpLogin) throw new WebError(503, "service_unavailable");
    return input.method === "mcp-login" ? options.mcpLogin.start(input.server) : options.mcpLogin.complete(input.redirect);
  }
  if (input.method === "mcp-edit") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.mcpEdit) throw new WebError(503, "service_unavailable");
    return options.mcpEdit(input.edit);
  }
  if (input.method === "group-policies") {
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.groupPolicyPage) throw new WebError(503, "service_unavailable");
    return options.groupPolicyPage.view();
  }
  if (input.method === "group-policy-save" || input.method === "group-policy-move") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.groupPolicyPage) throw new WebError(503, "service_unavailable");
    return input.method === "group-policy-save" ? options.groupPolicyPage.save(input.id, input.input) : options.groupPolicyPage.move(input.id, input.input);
  }
  if (input.method === "settings") {
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.settings) throw new WebError(503, "service_unavailable");
    return options.settings.view();
  }
  if (input.method === "setting-save") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.settings) throw new WebError(503, "service_unavailable");
    return options.settings.save(input.key, input.value, input.from);
  }
  if (input.method === "restart") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (!options.restart) throw new WebError(503, "service_unavailable");
    const outcome = options.restart();
    if (outcome === "busy") throw new WebError(409, "session_busy");
    if (outcome === "stopping" || outcome === "failed") throw new WebError(503, "service_unavailable");
    const result: WebRestartResult = { outcome };
    return result;
  }
  if (input.method === "usage") return channel.usage(input.refresh);
  if (input.method === "stop") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.stopOwnerTurn(input.sessionId);
  }
  if (input.method === "space-instructions") return channel.spaceInstructions(input.sessionId);
  if (input.method === "space-create" || input.method === "space-update" || input.method === "space-delete" || input.method === "space-instructions-save") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (input.method === "space-create") return channel.createSpace(input.input.title, input.input.icon);
    if (input.method === "space-update") return channel.updateSpace(input.sessionId, input.input);
    if (input.method === "space-delete") return channel.deleteSpace(input.sessionId);
    return channel.saveSpaceInstructions(input.sessionId, input.input.text, input.input.rev);
  }
  if (input.method === "task-action") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.taskAction(input.sessionId, input.taskId, input.action);
  }
  if (input.method === "model") return channel.model(input.sessionId);
  if (input.method === "voice") return channel.voiceSettings();
  if (input.method === "subsessions") { options.subsessionsViewed?.(); return channel.subsessionList(input.query, input.groups ? { groups: true } : {}); }
  if (input.method === "subsession") { options.subsessionsViewed?.(); return channel.subsession(input.id, input.groups ? { groups: true } : {}); }
  if (input.method === "subsession-message") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.messageSubsession(input.id, input.input, input.groups ? { groups: true } : {});
  }
  if (input.method === "subsession-done") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.markSubsessionDone(input.id, input.input, input.groups ? { groups: true } : {});
  }
  if (input.method === "push-register" || input.method === "push-unregister" || input.method === "presence") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    if (input.method === "presence") return channel.reportPresence(input.login, input.active);
    return input.method === "push-register" ? channel.registerPushDevice(input.device) : channel.unregisterPushDevice(input.token);
  }
  if (input.method === "home") return channel.home();
  if (input.method === "home-snapshot") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.homeSnapshot(input.snapshot);
  }
  if (input.method === "credential-submit") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.submitCredential(input.id, input.input);
  }
  if (input.method === "permission-revoke") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.revokePermission(input.grantId);
  }
  if (input.method === "permission-decide") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.decidePermission(input.id, input.decision);
  }
  if (input.method === "takeover-accept") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    return channel.acceptTakeover(input.id, input.force === true);
  }
  if (input.method === "takeover-finish") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    if (!channel.ownerId) throw new WebError(409, "owner_setup_required");
    return channel.finishTakeover(input.id, input.result, input.url, input.label);
  }
  if (input.method === "voice-language") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.setVoiceLanguage(input.language);
  }
  if (input.method === "model-switch") {
    if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
    return channel.switchModel(input.sessionId, input.model, input.from);
  }
  if (input.epoch !== channel.events.epoch) throw new WebError(409, "epoch_changed");
  if (input.method === "dismiss") return channel.resolveInterrupted(input.requestId, "dismissed");
  return channel.receive(input.input);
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
