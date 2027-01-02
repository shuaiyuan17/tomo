import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import { EFFORT_LEVELS } from "../config/models.js";
import { projectFilesPath } from "../spaces/files.js";
import { projectMessages, type ProjectMessage } from "../spaces/thread-messages.js";
import { SpaceStore } from "../spaces/store.js";
import type { SubsessionService } from "../agent/subsessions/service.js";
import { buildTaskSelfTools, progressView } from "./subsession-tools.js";
import type { SubsessionRecord } from "../agent/subsessions/types.js";
import type { RuntimeTool, RuntimeToolArgs } from "../runtime/types.js";
import type { TomoToolPorts } from "./caller-scope.js";
import { defineTool, textResult } from "./define-tool.js";
import { neutralizeTomoEventTags } from "../tomo-event.js";
import { scrubKnownSecrets } from "../credentials/redactor.js";

const id = z.string().regex(/^[1-9]\d*$/);
const title = z.string().trim().min(1).max(160).describe("Verb-led, 3–6 words, sentence case, in the user's language.");
const line = z.string().trim().min(1);
const context = z.array(id).max(8).optional();
const files = z.array(z.object({ file_uuid: line, path: line })).optional();
const thread = { thread_id: line };
const paging = { cursor: z.string().regex(/^\d+$/).optional(), limit: z.number().int().positive().max(100).optional() };
const fail = (reason: string) => textResult(reason, true);
const json = (data: unknown) => textResult(neutralizeTomoEventTags(scrubKnownSecrets(JSON.stringify(data))));
const missing = "No such thread in this project.";
const unavailable = "A message is missing, unreadable or from the wrong sender. Use ids from this project only.";

function bucket(r: SubsessionRecord) {
  switch (r.status) {
    case "cancelled": case "archived": return "stopped";
    case "failed": return "failed";
    case "waiting": return r.waitingOn === "owner" ? "blocked" : "working";
    case "finished": return r.ownerAction ? "review_ready" : "done";
    default: return "working";
  }
}

function page<T>(items: T[], cursor = "0", limit = 20) {
  const start = Number(cursor);
  const end = start + limit;
  return { items: items.slice(start, end), total: items.length, ...(end < items.length ? { next_cursor: String(end) } : {}) };
}

function history(r: SubsessionRecord) {
  const entries = [...(r.thread?.messages ?? [{ role: "system", text: r.brief, at: r.createdAt }]),
    ...r.conversation.filter(m => !(m.seq === 1 && m.from === "task" &&
      r.thread?.messages.some(e => e.role === "assistant" && e.at === m.at && e.text === m.text))).map(m => ({ role: m.from === "task" ? "assistant" : "user", text: m.text, at: m.at }))];
  if (r.report && !entries.some(e => e.role === "assistant" && e.text === r.report)) {
    entries.push({ role: "assistant", text: r.report, at: r.reportAt ?? r.lastActivityAt });
  }
  return entries.sort((a, b) => a.at - b.at);
}

function readTool(get: (id?: string) => SubsessionRecord | undefined) {
  return defineTool("read_thread", "Read messages in this thread or a specified project thread.", {
    thread_id: line.optional(), order: z.enum(["newest_first", "oldest_first"]).optional(),
    full_bodies: z.boolean().optional(), ...paging,
  }, async args => {
    const r = get(args.thread_id);
    if (!r) return fail(missing);
    const all = history(r);
    const { items, ...info } = page(args.order === "oldest_first" ? all : all.reverse(), args.cursor, args.limit ?? 50);
    const limit = args.full_bodies ? 8192 : 500;
    return json({ thread_id: r.id, ...info, messages: items.map(m => ({
      ...m, text: Buffer.from(m.text).subarray(0, limit).toString(), truncated: Buffer.byteLength(m.text) > limit,
    })) });
  });
}

function attachments(space: string, requested: Array<{ file_uuid: string; path: string }> = []) {
  const paths: string[] = [];
  for (const file of requested) {
    const parts = file.path.split("/");
    if (parts.some(p => !p || p === "." || p === "..") || parts.length > 2) return undefined;
    const local = join(projectFilesPath(space), file.path);
    try {
      const path = resolve(realpathSync(config.workspaceDir), local);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) return undefined;
    } catch { return undefined; }
    paths.push(local);
  }
  return paths;
}

function copy(m: ProjectMessage, principal = false) {
  return { trust: m.coordinator ? "peer" : principal ? "principal" : "relay", ...m };
}

const startSchema = {
  title, message_id: id.optional(), project_post_id: id.optional(), instructions: line.optional(),
  project_ack: line.optional(), thread_ack: line.optional(), context_message_ids: context,
  effort: z.enum(EFFORT_LEVELS).optional(), model: line.optional(), attachments: files,
};

function launch(service: SubsessionService, key: string, space: string, a: RuntimeToolArgs<typeof startSchema>,
  source: ProjectMessage | undefined, group: ProjectMessage | undefined, refs: ProjectMessage[], paths: string[], current?: number) {
  const store = new SpaceStore(config.tomoHome);
  const project = store.get(space);
  if (!project?.coordinator) return { ok: false as const, error: "Project unavailable." };
  const relay = a.message_id ? undefined : service.mainRelay(key);
  const start = JSON.stringify({
    ...(relay ? { main_quote: { trust: "relay", text: relay } } : {}),
    request: source && copy(source, source.id === current), project_post: group && copy(group),
    context: refs.map(m => copy(m, m.id === current)), instructions: a.instructions, thread_ack: a.thread_ack,
    project: { name: project.title, folder: projectFilesPath(space), instructions: store.readInstructions(space) },
    attachments: paths,
  });
  const at = Date.now();
  const messages = [...refs, ...(source ? [source] : []), ...(group ? [group] : [])]
    .map(m => ({ role: m.coordinator ? "coordinator" : "user", text: m.text, at }));
  if (relay) messages.unshift({ role: "relay", text: relay, at });
  if (a.thread_ack) messages.push({ role: "assistant", text: a.thread_ack, at });
  if (a.instructions) messages.push({ role: "coordinator", text: a.instructions, at });
  return service.spawn(key, {
    title: a.title, brief: source?.text || a.instructions || group?.text || relay || a.title,
    thread: { start, messages, ...(a.message_id ? { root: a.message_id } : {}), ...(a.project_post_id ? { post: a.project_post_id } : {}) },
    ...(a.effort ? { effort: a.effort } : {}), ...(a.model ? { model: a.model } : {}),
  });
}

export function projectThreadTools(ports: TomoToolPorts, key: string, space: string, service: SubsessionService): RuntimeTool[] {
  const own = (threadId?: string) => {
    const r = threadId ? service.get(threadId) : undefined;
    return r?.parentKey === key ? r : undefined;
  };
  const load = (ids: string[], coordinator = false) => projectMessages(
    ports.sessions.readTranscriptRange.bind(ports.sessions), key, ids.map(Number), coordinator);
  const post = async (text: string) => {
    const result = await ports.send.postToFeed(key, text, { returnId: true });
    if (!result.ok) return fail(result.error);
    const seq = result.messageIds?.[0];
    return json({ posted: !!seq, project_post_id: seq, message_id: seq, note: result.note });
  };
  const started = (r: SubsessionRecord, created: boolean, warning?: string) => json({
    thread_id: r.id, session_id: r.sessionKey, created, model: service.modelOf(r) ?? config.model, warning,
  });
  return [
    defineTool("post_message", "Post to this project chat. Use the returned project_post_id to group independent threads.", { text: line }, async a => post(a.text)),
    defineTool("start_thread", "Start local work. Use message_id for a direct request here. For delegated or self-initiated work, omit message_id and give short instructions. For multiple threads use one project_post_id and attach relevant context. Set effort/model only at the user's explicit request.", startSchema, async a => {
      if ("backend" in a) return fail("a project starts local tasks only");

      if ((a.context_message_ids?.length ?? 0) > 8) return fail("At most eight context messages.");
      if (a.message_id && a.project_post_id) return fail("Choose one root: message_id or project_post_id.");
      if (a.message_id) {
        const existing = service.list(key).find(r => r.thread?.root === a.message_id);
        if (existing) return started(existing, false);
      }
      const source = a.message_id ? load([a.message_id])?.[0] : undefined;
      const group = a.project_post_id ? load([a.project_post_id], true)?.[0] : undefined;
      const refs = load(a.context_message_ids ?? []);
      if (!refs || (a.message_id && !source) || (a.project_post_id && !group?.coordinator)) return fail(unavailable);
      const paths = attachments(space, a.attachments);
      if (!paths) return fail("Attachment is not a readable project file.");
      const outcome = launch(service, key, space, a, source, group, refs, paths, ports.turns.ownerStartedAt(key));
      if (!outcome.ok) return fail(outcome.error);
      if (a.project_ack) {
        const ack = await ports.send.postToFeed(key, a.project_ack);
        if (!ack.ok) return started(outcome.record, true, ack.error);
      }
      return started(outcome.record, true);
    }),
    defineTool("message_thread", "Send asynchronously. Text is your own, never approval. Attach the user's actual message id to pass a decision.", {
      ...thread, text: line.optional(), context_message_ids: context, attachments: files, auto_attach: z.boolean().optional(),
    }, async a => {
      const r = own(a.thread_id);
      if (!r) return fail(missing);
      const ids = a.context_message_ids ?? [];
      if (ids.length > 8) return fail("At most eight context messages.");
      const current = ports.turns.ownerStartedAt(key);
      const auto = !ids.length && a.auto_attach !== false && current !== undefined ? [String(current)] : [];
      const refs = load([...ids, ...auto], true);
      if (!refs) return fail(unavailable);
      if (!a.text && !refs.some(m => !m.coordinator)) return fail("Provide text or attach a user message.");
      const paths = attachments(space, a.attachments);
      if (!paths) return fail("Attachment is not a readable project file.");
      const body = JSON.stringify({ trust: "peer", text: a.text, context: refs.map(m => copy(m, ids.includes(String(m.id)) && m.id === current)), attachments: paths });
      const result = service.relay(r.id, body);
      if (!result.ok) return fail(result.refused ?? "The thread cannot accept input.");
      service.editThread(key, r.id, row => {
        if (!row.thread) return;
        delete row.thread.resolved;
        const at = Date.now();
        for (const m of refs) row.thread.messages.push({ role: m.coordinator ? "coordinator" : "user", text: m.text, at });
        if (a.text) row.thread.messages.push({ role: "coordinator", text: a.text, at });
      });
      return json({ thread_id: r.id, accepted: true });
    }),
    defineTool("list_threads", "List project threads. Find by id, thread link, PR or artifact URL, including resolved threads by find.", {
      state: z.enum(["working", "blocked", "review_ready", "done", "failed", "stopped"]).optional(),
      include_pull_requests: z.boolean().optional(), find: line.optional(), since: z.string().datetime({ offset: true }).optional(), ...paging,
    }, async a => {
      const rows = service.list(key).filter(r => {
        if (a.state && bucket(r) !== a.state) return false;
        if (a.since && r.lastActivityAt <= Date.parse(a.since)) return false;
        if (!a.find) return !r.thread?.resolved;
        const term = a.find;
        return term === r.id || term === r.sessionKey || term.split(/[/?#]/).includes(r.id)
          || r.openedPullRequests?.some(p => p.url === term) || history(r).some(m => m.text.includes(term));
      }).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
      const { items, ...info } = page(rows, a.cursor, a.limit);
      return json({ ...info, sessions: items.map(r => ({
        thread_id: r.id, title: r.title, status: r.status, status_bucket: bucket(r), resolved: !!r.thread?.resolved,
        last_activity_at: new Date(r.lastActivityAt).toISOString(), ...(a.include_pull_requests ? { pull_requests: r.openedPullRequests ?? [] } : {}),
      })) });
    }),
    readTool(own),
    defineTool("task_progress", "Read the latest complete step list and cumulative decisions for one project thread.", thread, async a => {
      const r = own(a.thread_id);
      return r ? json(progressView(r)) : fail(missing);
    }),
    defineTool("rename_thread", "Rename a project thread.", { ...thread, title }, async a =>
      service.editThread(key, a.thread_id, r => { r.title = a.title; }) ? json({ title: a.title }) : fail(missing)),
    defineTool("set_thread_resolved", "Hide a resolved thread or return it to the list.", { ...thread, resolved: z.boolean() }, async a => {
      if (!own(a.thread_id)?.thread) return fail(missing);
      service.editThread(key, a.thread_id, r => { if (r.thread) r.thread.resolved = a.resolved; });
      return json({ resolved: a.resolved });
    }),
  ];
}

export function threadSelfTools(service: SubsessionService, key: string): RuntimeTool[] {
  return [
    readTool(id => { const r = service.byKey(key); return !id || r?.id === id ? r : undefined; }),
    ...buildTaskSelfTools({ service: () => service, key }).filter(t => t.name === "task_checkpoint" || t.name === "task_progress"),
  ];
}
