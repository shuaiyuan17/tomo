import { useCallback, useEffect, useRef, useState } from "react";
import type { WebBootstrap } from "./api.js";
import { ApiError, discardUpload, readStagedUpload, uploadImage } from "./api.js";
import type { WebFiledFile } from "../../src/web/protocol.js";
import { addFiles, filedAttachment, MAX_ATTACHMENTS, type KeptUpload, keptUploads, parseKeptUploads, replaceItems, restoredAttachment, restoringAttachment, takeSent, updateAttachment, uploadLimits, type Attachment } from "./uploads.js";
import { deferred, type Message } from "./i18n/message.js";

const failure = (error: unknown) => {
  if (!(error instanceof ApiError)) return deferred.t("chat:attach.failed");
  switch (error.code) {
    case "not_image": return deferred.t("chat:attach.error.notImage");
    case "too_large": return deferred.t("chat:attach.error.tooLarge");
    case "no_space": return deferred.t("chat:attach.error.noSpace");
    case "uploads_disabled": return deferred.t("chat:attach.error.disabled");
    case "epoch_changed": return deferred.t("chat:attach.error.restarted");
    case "upload_limit": return deferred.t("chat:attach.error.limit");
    default: return deferred.t("chat:attach.failed");
  }
};

const NONE: readonly Attachment[] = [];
const NO_NOTE: Message[] = [];

/**
 * The composer's attachment tray: each file uploads as soon as it is added;
 * failed ones can be retried. `allow`: which kinds the daemon keeps (bootstrap capabilities).
 * `targetId`: the conversation on screen when the tray is its own (trayOwner).
 * On any other the tray is kept but not shown, so nothing attached in one
 * conversation is sent from another.
 */
export function useAttachments(bootstrap: WebBootstrap | undefined, refresh: () => Promise<WebBootstrap>, targetId: string | undefined,
  allow: { images: boolean; files: boolean } = { images: true, files: false }) {
  const [items, setItems] = useState<Attachment[]>([]);
  /** Why some files were not added, worded when shown (see noteText). */
  const [note, setNote] = useState<Message[]>([]);
  /**
   * The one source of truth for the tray. Every change goes through `commit`,
   * which updates it synchronously and only then schedules the render, so two
   * changes in one tick (remove then add, a send's take then a paste) each
   * see the other. React state is only its rendered copy.
   */
  const list = useRef<Attachment[]>([]);
  /** Where this tab keeps its finished uploads across a reload (see KeptUpload). */
  const storageKey = targetId ? `tomo-tray:${targetId}` : undefined;
  const kept = useRef(storageKey);
  // A conversation with no tray of its own on screen: this one's uploads are still kept for where they belong.
  if (storageKey) kept.current = storageKey;
  /** Whether the last write of the kept uploads went through. */
  const stored = useRef(true);
  const commit = useCallback((change: (current: readonly Attachment[]) => Attachment[], persist = true) => {
    list.current = change(list.current);
    setItems(list.current);
    if (persist && kept.current) {
      const keep = keptUploads(list.current);
      try { if (keep.length) sessionStorage.setItem(kept.current, JSON.stringify(keep)); else sessionStorage.removeItem(kept.current); }
      catch { stored.current = false; return; /* Storage can be unavailable: the tray just does not survive a reload. */ }
      stored.current = true;
    }
  }, []);
  const aborts = useRef(new Map<string, AbortController>());
  const counter = useRef(0);
  const readBack = useCallback(async (key: string, item: KeptUpload) => {
    const controller = new AbortController();
    aborts.current.set(key, controller);
    let found: Awaited<ReturnType<typeof readStagedUpload>>;
    try { found = await readStagedUpload(item.uploadId, controller.signal); }
    catch {
      aborts.current.delete(key);
      if (controller.signal.aborted) return;
      commit((old) => updateAttachment(old, key, { status: "failed", error: deferred.t("chat:attach.failed") }));
      return;
    }
    aborts.current.delete(key);
    if (controller.signal.aborted || !list.current.some((entry) => entry.key === key)) return;
    if (!found) { commit((old) => old.filter((entry) => entry.key !== key)); return; }
    const existing = list.current.find((entry) => entry.key === key);
    if (existing?.preview) URL.revokeObjectURL(existing.preview);
    const preview = found.kind === "image" ? URL.createObjectURL(found.blob) : "";
    const size = found.kind === "image" ? found.blob.size : found.size;
    commit((old) => updateAttachment(old, key, { ...restoredAttachment(key, { ...item, kind: found.kind === "image" ? item.kind : "file" }, preview, size), restore: undefined }));
  }, [commit]);

  /** An item leaving the tray: its upload stops, its staged copy and preview go. */
  const release = useCallback((item: Attachment) => {
    aborts.current.get(item.key)?.abort();
    if (item.uploadId && bootstrap) discardUpload(item.uploadId, bootstrap);
    if (item.preview) URL.revokeObjectURL(item.preview);
  }, [bootstrap]);

  const upload = useCallback((item: Attachment) => {
    if (!bootstrap || !targetId) { commit((old) => updateAttachment(old, item.key, { status: "failed", error: deferred.t("chat:attach.error.offline") })); return; }
    const controller = new AbortController();
    aborts.current.set(item.key, controller);
    commit((old) => updateAttachment(old, item.key, { status: "uploading", progress: 0, error: undefined }));
    let lastPercent = -1;
    uploadImage(item.file, targetId, bootstrap, refresh, (progress) => {
      const percent = Math.round(progress * 100);
      if (percent === lastPercent) return;
      lastPercent = percent;
      commit((old) => updateAttachment(old, item.key, { progress }), false);
    }, controller.signal)
      .then((value) => {
        if (!list.current.some((entry) => entry.key === item.key)) { discardUpload(value.uploadId, bootstrap); return; }
        // The server decides what it is by its bytes: a file the browser called an image may come back a plain file.
        const kind = value.kind ?? "image";
        if (kind === "file" && item.preview) URL.revokeObjectURL(item.preview);
        commit((old) => updateAttachment(old, item.key, { status: "done", progress: 1, uploadId: value.uploadId, kind, ...(kind === "file" ? { preview: "" } : {}) }));
      }, (error) => {
        if (controller.signal.aborted) return;
        commit((old) => updateAttachment(old, item.key, { status: "failed", error: failure(error) }));
      })
      .finally(() => aborts.current.delete(item.key));
  }, [bootstrap, refresh, targetId, commit]);

  /** Returns the keys of the attachments added. */
  const add = useCallback((files: File[]): string[] => {
    if (!files.length) return [];
    const { next, added, note: message } = addFiles(list.current, files, (file, image) => {
      return { key: `a${++counter.current}`, file, preview: image ? URL.createObjectURL(file) : "", kind: image ? "image" : "file", status: "uploading", progress: 0 };
    }, allow, uploadLimits(bootstrap?.capabilities));
    commit(() => next);
    setNote(message);
    for (const item of added) upload(item);
    return added.map((item) => item.key);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `allow` is a fresh object from the caller every render; its two flags are what count
  }, [upload, commit, bootstrap, allow.images, allow.files]);

  /**
   * Resend, atomically: the items in `dropKeys` (the previous resend's) leave
   * and `filed` (this one's already-filed files) come in, in one change, so
   * nothing removed can come back and nothing added can be lost. Returns the
   * new items' keys.
   */
  const replaceAll = useCallback((dropKeys: readonly string[], filed: readonly WebFiledFile[]): string[] => {
    const added = filed.map((file) => filedAttachment(`a${++counter.current}`, file));
    const { next, dropped } = replaceItems(list.current, dropKeys, added);
    for (const item of dropped) release(item);
    commit(() => next);
    if (dropped.length) setNote([]);
    return added.map((item) => item.key);
  }, [commit, release]);

  const remove = useCallback((key: string) => {
    const item = list.current.find((entry) => entry.key === key);
    if (!item) return;
    release(item);
    commit((old) => old.filter((entry) => entry.key !== key));
    setNote([]);
  }, [commit, release]);

  const retry = useCallback((key: string) => {
    const item = list.current.find((entry) => entry.key === key);
    if (!item) return;
    // A kept upload is read back again, never uploaded (its File is only a name and a size).
    if (item.restore) { commit((old) => updateAttachment(old, key, { status: "uploading", error: undefined })); void readBack(key, item.restore); }
    else upload(item);
  }, [upload, commit, readBack]);

  /**
   * After a send is accepted: the attachments it captured (keys taken when
   * Send was pressed) leave the tray; their previews belong to the pending
   * bubble. Anything added while it was sending stays for the next message.
   */
  const take = useCallback((keys: readonly string[]): Attachment[] => {
    const { taken, kept } = takeSent(list.current, keys);
    commit(() => kept);
    if (!kept.length) setNote([]);
    return taken;
  }, [commit]);

  /**
   * After a reload: the uploads this tab had finished come back into the
   * tray. Each shows at once as uploading (so it counts, stays kept, and Send
   * waits), then is read back from the server: done with its thumbnail;
   * gone (sent, discarded, expired: 404) and it leaves; anything else (a
   * network error, a send still filing it: 409) and it shows as failed with
   * Retry: kept, and Send stays off until the owner retries or removes it.
   */
  const restored = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!storageKey || restored.current === storageKey) return;
    restored.current = storageKey;
    let wanted: KeptUpload[];
    try { wanted = parseKeptUploads(sessionStorage.getItem(storageKey)); } catch { return; }
    const fresh = wanted.filter((item) => !list.current.some((entry) => entry.uploadId === item.uploadId))
      .slice(0, Math.max(0, MAX_ATTACHMENTS - list.current.length)).map((item) => restoringAttachment(`a${++counter.current}`, item));
    if (!fresh.length) return;
    commit((old) => [...fresh, ...old]);
    for (const item of fresh) void readBack(item.key, item.restore!);
  }, [storageKey, commit, readBack]);

  useEffect(() => () => {
    for (const controller of aborts.current.values()) controller.abort();
    aborts.current.clear();
    for (const item of list.current) if (item.preview) URL.revokeObjectURL(item.preview);
  }, []);
  /** Whether a reload now would bring the whole tray back. */
  const survivesReload = useCallback(() => !list.current.length || (stored.current && !!kept.current && keptUploads(list.current).length === list.current.length), []);
  return { items: targetId ? items : NONE, survivesReload, note: targetId ? note : NO_NOTE, add, replaceAll, remove, retry, take };
}
