import { timingSafeEqual } from "node:crypto";
import { mcpAddSchema, mcpLoginCompleteSchema, mcpLoginSchema, mcpReconnectSchema, mcpRemoveSchema, mcpToggleSchema, WebError,
  type WebMcpEditResult, type WebMcpLive } from "../protocol.js";
import { mcpView } from "../config-view.js";
import { SERVER_NAME_RE } from "../../mcp/names.js";
import type { McpConfigEdit } from "../../mcp/config-edit.js";
import { body, capture, json, required, type RequestContext } from "./route.js";

const sameRev = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function mcpServers({ server: { mcpRev }, deps, res, rpc }: RequestContext): Promise<void> {
  const saved = await required(deps.data.config).mcp();
  // Live health is whatever the SDK reports; unreachable is "unknown", never healthy.
  const live = await rpc({ method: "mcp-status" }).then((value) => ({ available: true, ...value as WebMcpLive }),
    (): { available: false } & WebMcpLive => ({ available: false, sessions: [], oauth: [] }));
  json(res, 200, mcpView(saved, live, mcpRev));
}

/** Reconnect one MCP server on the owner conversation's live session. */
export async function reconnectMcp({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = mcpReconnectSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_mcp_reconnect");
  json(res, 200, await rpc({ method: "mcp-reconnect", epoch, server: parsed.data.server }));
}

/** Sign in to one MCP server (the page opens the URL in a new tab). */
export async function mcpLogin({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = mcpLoginSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_mcp_login");
  json(res, 200, await rpc({ method: "mcp-login", epoch, server: parsed.data.server }));
}

/**
 * Hand over the address a browser on another device ended on. It carries a
 * one-time code: it is never logged or echoed.
 */
export async function completeMcpLogin({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = mcpLoginCompleteSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_mcp_login");
  json(res, 200, await rpc({ method: "mcp-login-complete", epoch, redirect: parsed.data.redirect }));
}

/** Add mcpServers entries: the daemon writes config.json (locked, backed up). */
export async function addMcpServers({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = mcpAddSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_mcp_edit");
  const edit: McpConfigEdit = { op: "add", servers: parsed.data.servers };
  json(res, 200, await rpc({ method: "mcp-edit", epoch, edit }));
}

/** Turn an mcpServers entry on or off (PATCH), or remove it (DELETE). */
export async function editMcpServer({ server: { mcpRev }, deps, req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const encoded = capture(params, 0);
  const raw = await body(req);
  let name: string;
  try { name = decodeURIComponent(encoded); } catch { throw new WebError(400, "invalid_mcp_edit"); }
  if (!SERVER_NAME_RE.test(name)) throw new WebError(400, "invalid_mcp_edit");
  const parsed = req.method === "PATCH" ? mcpToggleSchema.safeParse(raw) : mcpRemoveSchema.safeParse(raw);
  if (!parsed.success) throw new WebError(400, "invalid_mcp_edit");
  // The page names the version it saw by its keyed `rev`; the daemon gets
  // the plain digest of that version, and refuses the edit if the entry
  // changed again before its locked write.
  const { fingerprints } = await required(deps.data.config).mcp();
  const from = Object.hasOwn(fingerprints, name) ? fingerprints[name] : undefined;
  if (from === undefined) { json(res, 200, { ok: false, error: "mcp_not_found", name } satisfies WebMcpEditResult); return; }
  if (!sameRev(mcpRev(name, from), parsed.data.rev)) { json(res, 200, { ok: false, error: "mcp_changed", name } satisfies WebMcpEditResult); return; }
  const edit: McpConfigEdit = "enabled" in parsed.data && typeof parsed.data.enabled === "boolean"
    ? { op: "set-enabled", name, enabled: parsed.data.enabled, from } : { op: "remove", name, from };
  json(res, 200, await rpc({ method: "mcp-edit", epoch, edit }));
}
