import type { SubsessionDoneInput, SubsessionMessageInput, WebSubsessionDoneResult, WebSubsessionMessageResult } from "../../src/web/protocol.js";
import type { EventEnvelope, MessageInput, WebBootstrap, WebCompactResult, WebCredentialResult, WebCredentialSubmit, WebDecision, WebDecisionResult, WebEvent, WebPermissionDecision, WebPermissionResult, WebRequest, TaskAction, WebStreamSnapshot, WebStopResult, WebTaskActionResult } from "../../src/web/protocol.js";
import type { WebSpaceCreated, WebSpaceInstructions } from "../../src/web/space-protocol.js";

/** `detail`: the answer's other string fields (WebError's detail). */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail: Readonly<Record<string, string>> = {}) { super(code); }
}
function stringFields(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => entry[0] !== "error" && typeof entry[1] === "string"));
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1${path}`, { ...init, credentials: "same-origin",
    headers: { "x-tomo-request": "1", ...init?.headers } });
  if (!response.ok) {
    const value = await response.json().catch(() => ({}));
    throw new ApiError(response.status, value.error ?? "unavailable", stringFields(value));
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

let entryToken: string | null | undefined;
export async function readBootstrap(signal?: AbortSignal): Promise<WebBootstrap> {
  if (entryToken === undefined) {
    const url = new URL(window.location.href);
    entryToken = url.searchParams.get("t");
    url.searchParams.delete("t");
    window.history.replaceState(window.history.state, "", url);
  }
  const value = await api<WebBootstrap>(`/bootstrap${entryToken ? `?t=${encodeURIComponent(entryToken)}` : ""}`, { signal });
  entryToken = null; // Only the HttpOnly cookie persists the login.
  return value;
}

/**
 * Every mutation carries the CSRF token and the daemon epoch. Only a definite,
 * pre-admission CSRF rejection may be retried, with the same request id and
 * epoch; an uncertain transport failure must never resubmit.
 */
export async function mutate<T>(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", input: unknown,
  bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>, keepalive = false): Promise<T> {
  const send = (csrfToken: string) => api<T>(path, { method, keepalive, headers: {
    "content-type": "application/json", "x-tomo-csrf": csrfToken, "x-tomo-epoch": bootstrap.epoch,
  }, body: JSON.stringify(input) });
  try { return await send(bootstrap.csrfToken); }
  catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403 || error.code !== "invalid_csrf") throw error;
    const fresh = await refresh();
    if (fresh.epoch !== bootstrap.epoch) throw new ApiError(409, "epoch_changed");
    return send(fresh.csrfToken);
  }
}

export function sendMessage(input: MessageInput, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebRequest> {
  return mutate<WebRequest>("/messages", "POST", input, bootstrap, refresh);
}

/** The owner dealt with an interrupted request: its bubble goes, the record stays. */
export function dismissRequest(requestId: string, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebRequest> {
  return mutate<WebRequest>(`/messages/${requestId}/dismiss`, "POST", {}, bootstrap, refresh);
}

const page = crypto.randomUUID();

/** Somebody is at this page, or no longer (presence.ts). Sent also as the page goes away. */
export function reportPresence(active: boolean, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<void> {
  return mutate<void>("/presence", "POST", { page, active }, bootstrap, refresh, true);
}

/** A picture of Tomo's home, answering a `home-look` (only ever then). */
export function postHomeSnapshot(input: { requestId?: string; revision: string; png: string }, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<unknown> {
  return mutate<unknown>("/home/snapshot", "POST", input, bootstrap, refresh);
}

/** The permission card's answer, on its own route like the credential card's. */
export function decidePermission(id: string, decision: WebPermissionDecision, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebPermissionResult> {
  return mutate<WebPermissionResult>(`/permissions/${encodeURIComponent(id)}`, "POST", { decision }, bootstrap, refresh);
}

/** The owner's pick of an option. Answers with the question as it stands: this pick, or what settled it first. `to`: told to the task that asks, from its own page. */
export async function answerDecision(id: number, option: number, to: "task" | undefined, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebDecision> {
  return (await mutate<WebDecisionResult>(`/decisions/${id}/answer`, "POST", { requestId: crypto.randomUUID(), option, ...(to ? { to } : {}) }, bootstrap, refresh)).decision;
}

/** The credential card's answer, on its own route (never /messages, so no bubble and no journal). */
export function submitCredential(id: string, input: WebCredentialSubmit, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebCredentialResult> {
  return mutate<WebCredentialResult>(`/credentials/${encodeURIComponent(id)}`, "POST", input, bootstrap, refresh);
}

/** The owner conversation's turn, or the space's or group's `sessionId` names. */
export function stopTurn(bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>, sessionId?: string): Promise<WebStopResult> {
  return mutate<WebStopResult>("/stop", "POST", sessionId ? { sessionId } : {}, bootstrap, refresh);
}

/** `coordinator`: make it a project. Only here: a space cannot become one later, nor stop being one. */
export function createSpace(title: string, icon: string | null, coordinator: boolean, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebSpaceCreated> {
  return mutate<WebSpaceCreated>("/spaces", "POST", { title, ...(icon ? { icon } : {}), ...(coordinator ? { coordinator: true } : {}) }, bootstrap, refresh);
}

/** Rename a space, or change its icon (null: the default). */
export function updateSpace(sessionId: string, change: { title?: string; icon?: string | null }, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<unknown> {
  return mutate<unknown>(`/spaces/${sessionId}`, "PATCH", change, bootstrap, refresh);
}

/** Off the sidebar and closed; its files stay where they are. */
export function deleteSpace(sessionId: string, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<unknown> {
  return mutate<unknown>(`/spaces/${sessionId}`, "DELETE", { confirm: true }, bootstrap, refresh);
}

export function spaceInstructions(sessionId: string): Promise<WebSpaceInstructions> {
  return api<WebSpaceInstructions>(`/spaces/${sessionId}/instructions`);
}

/** `rev`: the revision shown; a save over another one is refused (409 space_changed). */
export function saveSpaceInstructions(sessionId: string, text: string, rev: string, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebSpaceInstructions> {
  return mutate<WebSpaceInstructions>(`/spaces/${sessionId}/instructions`, "PUT", { text, rev }, bootstrap, refresh);
}

/** Stop one running task of the owner conversation, or move a foreground one to the background. */
export function taskAction(sessionId: string, taskId: string, action: TaskAction, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebTaskActionResult> {
  return mutate<WebTaskActionResult>(`/sessions/${sessionId}/tasks/${encodeURIComponent(taskId)}/${action}`, "POST", {}, bootstrap, refresh);
}

/** Asks for the groups' and the projects' sub-sessions too: this page shows where each belongs (`WebSubsession.group`, `.parent`). */
export const SUBSESSION_GROUPS = "groups=1&projects=1";

/** The owner writes to one of their sub-sessions (the same as `/s <id> <text>`). */
export function messageSubsession(id: string, input: SubsessionMessageInput, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebSubsessionMessageResult> {
  return mutate<WebSubsessionMessageResult>(`/subsessions/${encodeURIComponent(id)}/messages?${SUBSESSION_GROUPS}`, "POST", input, bootstrap, refresh);
}

/** The owner did what a finished task's report asked (the same as `/s <id> done <report>`). */
export function markSubsessionDone(id: string, input: SubsessionDoneInput, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebSubsessionDoneResult> {
  return mutate<WebSubsessionDoneResult>(`/subsessions/${encodeURIComponent(id)}/done?${SUBSESSION_GROUPS}`, "POST", input, bootstrap, refresh);
}

export function requestCompact(bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>): Promise<WebCompactResult> {
  return mutate<WebCompactResult>("/compact-request", "POST", {}, bootstrap, refresh);
}

export interface StreamHandlers {
  snapshot(value: WebStreamSnapshot): void;
  update(event: WebEvent): void;
  cursor(value: string): void;
}
/**
 * The daemon writes a heartbeat every 15 s. A stream silent for longer than
 * this is dead even if no error says so (iOS drops a suspended page's
 * sockets without telling the reader), and is given up for a reconnect.
 */
const STREAM_IDLE_MS = 45_000;
// fetch, not EventSource: EventSource cannot set the `x-tomo-request` header.
export async function stream(cursor: string, signal: AbortSignal, handlers: StreamHandlers, idleMs = STREAM_IDLE_MS): Promise<void> {
  const response = await fetch(`/api/v1/events?cursor=${encodeURIComponent(cursor)}`, {
    signal, credentials: "same-origin", headers: { "x-tomo-request": "1" },
  });
  if (!response.ok || !response.body) throw new Error("Stream unavailable");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let idle: ReturnType<typeof setTimeout> | undefined;
  let stale = false;
  const watch = () => { clearTimeout(idle); idle = setTimeout(() => { stale = true; void reader.cancel().catch(() => {}); }, idleMs); };
  try {
    for (;;) {
      watch();
      const { value, done } = await reader.read();
      if (stale) throw new Error("Stream went quiet");
      if (done) throw new Error("Stream disconnected");
      buffer += value;
      if (buffer.length > 2 * 1024 * 1024) throw new Error("Stream limit exceeded");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const fields = Object.fromEntries(frame.split("\n").map((line) => {
          const at = line.indexOf(":"); return [line.slice(0, at), line.slice(at + 1).trimStart()];
        }));
        const { event, data } = fields;
        if (event === "snapshot" && data !== undefined) handlers.snapshot(JSON.parse(data) as WebStreamSnapshot);
        if (event === "update" && data !== undefined) handlers.update(JSON.parse(data) as EventEnvelope["event"]);
        if (fields.id) handlers.cursor(fields.id);
      }
    }
  } finally { clearTimeout(idle); await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export type { WebBootstrap };

/**
 * Upload one image or file for the next message (XHR, for upload progress).
 * Same gate as sending (CSRF, the daemon epoch, the owner's conversation) and
 * the same single CSRF retry as `mutate`.
 */
export function uploadImage(file: Blob, targetId: string, bootstrap: WebBootstrap, refresh: () => Promise<WebBootstrap>,
  onProgress: (fraction: number) => void, signal?: AbortSignal): Promise<{ uploadId: string; type: string; size: number; kind?: "image" | "file" }> {
  const send = (csrfToken: string) => new Promise<{ uploadId: string; type: string; size: number; kind?: "image" | "file" }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/v1/uploads?targetId=${encodeURIComponent(targetId)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("x-tomo-request", "1");
    xhr.setRequestHeader("x-tomo-csrf", csrfToken);
    xhr.setRequestHeader("x-tomo-epoch", bootstrap.epoch);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    xhr.onload = () => {
      let value: { error?: string } & Record<string, unknown> = {};
      try { value = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(value as unknown as { uploadId: string; type: string; size: number; kind?: "image" | "file" });
      else reject(new ApiError(xhr.status, value.error ?? "unavailable"));
    };
    xhr.onerror = () => reject(new ApiError(0, "network"));
    xhr.onabort = () => reject(new ApiError(0, "aborted"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
  return send(bootstrap.csrfToken).catch(async (error) => {
    if (!(error instanceof ApiError) || error.status !== 403 || error.code !== "invalid_csrf") throw error;
    const fresh = await refresh();
    if (fresh.epoch !== bootstrap.epoch) throw new ApiError(409, "epoch_changed");
    return send(fresh.csrfToken);
  });
}

/**
 * A staged upload this tab still holds after a reload (see use-attachments):
 * an image's bytes for its thumbnail, or a file's size. Undefined when it is
 * no longer there (sent, discarded, expired); throws on any other failure.
 */
export async function readStagedUpload(uploadId: string, signal?: AbortSignal): Promise<{ kind: "image"; blob: Blob } | { kind: "file"; size: number } | undefined> {
  const response = await fetch(`/api/v1/uploads/${uploadId}`, { signal, credentials: "same-origin", headers: { "x-tomo-request": "1" } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new ApiError(response.status, "unavailable");
  if ((response.headers.get("content-type") ?? "").startsWith("application/json")) {
    const value = await response.json() as { kind?: string; size?: unknown };
    return value.kind === "file" && typeof value.size === "number" ? { kind: "file", size: value.size } : undefined;
  }
  return { kind: "image", blob: await response.blob() };
}

/** Drop an upload the owner removed before sending (best effort: unsent uploads also expire). */
export function discardUpload(uploadId: string, bootstrap: WebBootstrap): void {
  void api(`/uploads/${uploadId}`, { method: "DELETE", headers: { "content-type": "application/json", "x-tomo-csrf": bootstrap.csrfToken, "x-tomo-epoch": bootstrap.epoch }, body: "{}" }).catch(() => {});
}
