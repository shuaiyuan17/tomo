import { cronChangeSchema, cronCreateSchema, cronEditSchema, groupPolicyMoveSchema, groupPolicySaveSchema, personaWriteSchema, restartSchema,
  settingSaveSchema, todoReopenSchema, todoResolveSchema, voiceLanguageChangeSchema, WebError, type WebSettingKey, type WebSkillsLive, type WebUsage } from "../protocol.js";
import { PERSONA_MAX_BYTES } from "../persona-files.js";
import { body, capture, json, required, type RequestContext } from "./route.js";

/** A persona file's body: the file's cap, every byte escaped at worst as a two-character JSON escape, and the envelope. */
const PERSONA_BODY_BYTES = PERSONA_MAX_BYTES * 2 + 1024;

export async function todos({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await deps.data.todos());
}

/** Written in the web process, under the store's own lock. */
export async function resolveTodo({ deps, req, res, params }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const parsed = todoResolveSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_todo_change");
  json(res, 200, deps.data.resolveTodo(id, parsed.data));
}

export async function reopenTodo({ deps, req, res, params }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const parsed = todoReopenSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_todo_change");
  json(res, 200, deps.data.reopenTodo(id, parsed.data.resolvedAt));
}

export async function memoryTree({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memory).tree());
}

export async function memoryFile({ deps, res, url }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memoryView).file(url.searchParams.get("path") ?? ""));
}

export async function memoryChecks({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memoryView).checks());
}

export async function memoryOverview({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memoryView).overview());
}

export async function memoryFolder({ deps, res, url }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memoryView).folder(url.searchParams.get("path") ?? "", url.searchParams.get("cursor")));
}

export async function memorySearch({ deps, res, url }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.memory).search(url.searchParams.get("q") ?? ""));
}

export function persona({ deps, res }: RequestContext): void {
  json(res, 200, required(deps.data.persona).list());
}

/** Written in the web process; the daemon notices by itself. */
export async function savePersona({ deps, req, res, params }: RequestContext): Promise<void> {
  const name = capture(params, 0);
  const parsed = personaWriteSchema.safeParse(await body(req, PERSONA_BODY_BYTES));
  if (!parsed.success) throw new WebError(400, "invalid_persona_write");
  json(res, 200, required(deps.data.persona).write(name, parsed.data.content, parsed.data.rev));
}

export async function cronJobs({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await deps.data.cron.list());
}

/** A new job for the owner's own conversation, written in the store's own transaction (no RPC). */
export async function createCronJob({ deps, req, res }: RequestContext): Promise<void> {
  const parsed = cronCreateSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_cron_change");
  json(res, 200, await deps.data.cron.create(parsed.data));
}

/** PATCH with `enabled` pauses or resumes; without, edits; DELETE has neither. */
export async function changeCronJob({ deps, req, res, params }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const raw = await body(req);
  if (req.method === "PATCH" && !(typeof raw === "object" && raw !== null && "enabled" in raw)) {
    const edit = cronEditSchema.safeParse(raw);
    if (!edit.success) throw new WebError(400, "invalid_cron_change");
    json(res, 200, await deps.data.cron.edit(id, edit.data.revision, { name: edit.data.name, message: edit.data.message, schedule: edit.data.schedule }));
    return;
  }
  const parsed = cronChangeSchema.safeParse(raw);
  if (!parsed.success || (req.method === "PATCH") !== (parsed.data.enabled !== undefined)) throw new WebError(400, "invalid_cron_change");
  json(res, 200, await deps.data.cron.change(id, parsed.data.revision, parsed.data.enabled));
}

export async function cost({ deps, res, url }: RequestContext): Promise<void> {
  json(res, 200, await deps.data.cost({ from: url.searchParams.get("from"), to: url.searchParams.get("to"), top: url.searchParams.get("top"),
    topTasks: url.searchParams.get("topTasks"), place: url.searchParams.get("place") }, deps.now?.() ?? Date.now()));
}

export async function machine({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.machine).view());
}

export async function config({ deps, res }: RequestContext): Promise<void> {
  json(res, 200, await required(deps.data.config).view());
}

export async function settings({ res, rpc }: RequestContext): Promise<void> {
  json(res, 200, await rpc({ method: "settings" }));
}

/** The daemon checks, writes under the config lock and refuses a key changed since the page showed it. */
export async function saveSetting({ req, res, params, rpc }: RequestContext, epoch: string): Promise<void> {
  const key = capture(params, 0);
  const parsed = settingSaveSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_setting");
  json(res, 200, await rpc({ method: "setting-save", epoch, key: key as WebSettingKey, value: parsed.data.value, from: parsed.data.from }));
}

export async function groupPolicies({ res, rpc }: RequestContext): Promise<void> {
  json(res, 200, await rpc({ method: "group-policies" }));
}

/** Checked and written by the daemon against the shown version. PATCH saves, POST `/move` moves. */
export async function saveGroupPolicy({ req, res, params, rpc, currentEpoch, requireOwner }: RequestContext): Promise<void> {
  const id = capture(params, 0);
  const move: string | undefined = params[1];
  if ((req.method === "POST") !== (move !== undefined)) throw new WebError(405, "method_not_allowed");
  const epoch = await currentEpoch();
  requireOwner();
  const raw = await body(req);
  if (move !== undefined) {
    const parsed = groupPolicyMoveSchema.safeParse(raw);
    if (!parsed.success) throw new WebError(400, "invalid_group_policy");
    json(res, 200, await rpc({ method: "group-policy-move", epoch, id, input: { rev: parsed.data.rev, move: parsed.data.move } }));
    return;
  }
  const parsed = groupPolicySaveSchema.safeParse(raw);
  if (!parsed.success) throw new WebError(400, "invalid_group_policy");
  json(res, 200, await rpc({ method: "group-policy-save", epoch, id, input: { rev: parsed.data.rev, entry: parsed.data.entry, accepted: parsed.data.accepted } }));
}

/** The owner's live session says what it loaded; without one, the workspace folder (read here, never through a link). */
export async function skills({ deps, res, rpc }: RequestContext): Promise<void> {
  const live = await rpc({ method: "skills" }).then((value) => value as WebSkillsLive, (): WebSkillsLive => null);
  json(res, 200, await deps.data.skills(live));
}

/** Cached in the daemon (USAGE_TTL_MS); refresh=1 forces a read, at most every USAGE_REFRESH_MIN_MS. */
export async function usage({ res, url, rpc }: RequestContext): Promise<void> {
  try { json(res, 200, await rpc({ method: "usage", refresh: url.searchParams.get("refresh") === "1" })); }
  catch (error) {
    // The daemon did not answer in time: a named state, not a dropped request.
    if (!(error instanceof WebError) || error.code !== "daemon_timeout") throw error;
    const now = Date.now();
    json(res, 200, { state: "timeout", windows: [], fetchedAt: now, updatedAt: null, nextRefreshAt: now, expiresAt: now, serverNow: now } satisfies WebUsage);
  }
}

export async function voice({ res, rpc }: RequestContext): Promise<void> {
  json(res, 200, await rpc({ method: "voice" }));
}

/** The voice language (config voice.language). */
export async function setVoiceLanguage({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  const parsed = voiceLanguageChangeSchema.safeParse(await body(req));
  if (!parsed.success) throw new WebError(400, "invalid_voice_language");
  json(res, 200, await rpc({ method: "voice-language", epoch, language: parsed.data.language }));
}

/** Restart Tomo (to apply mcpServers changes); refused while the owner's turn runs. */
export async function restart({ req, res, rpc }: RequestContext, epoch: string): Promise<void> {
  if (!restartSchema.safeParse(await body(req)).success) throw new WebError(400, "invalid_restart");
  json(res, 200, await rpc({ method: "restart", epoch }));
}
