import { useCallback, useState } from "react";
import type { TFunction } from "i18next";
import type { WebBootstrap, WebShelfFolder, WebShelfItem, WebShelfTrashed } from "../../../src/web/protocol.js";
import { ApiError, mutate } from "../api.js";
import { useAgentName } from "../agent-name.js";
import { useTranslation } from "../i18n/index.js";
import { saveBlob } from "../message-body.js";
import { shelfPath } from "./route.js";
import { shelfFileUrl } from "./shared.js";
import type { StuckNotice } from "../toast.js";

/**
 * Deleting and putting back more than one file, and a whole folder: one call per file through the
 * single-file routes, one after another. Each file keeps its own trash entry, so Undo puts back exactly
 * what went, and a file that could not go is named on its own. A folder goes once its files have:
 * only an empty one is removed (`DELETE /shelf/folder`, an `rmdir`), and putting a file back makes its folder again.
 */

/** The page's way to write: the session's bootstrap (with its capabilities) and how to renew it (Study's Mutator). */
export interface ShelfMutator { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap> }

/** What a delete asks about: files, or a folder (its files, `items`, all of them). */
export interface ShelfDeleteTarget { items: WebShelfItem[]; folder?: WebShelfFolder }

/** A folder's files as the list read them are all it has (nothing cut off): it can be deleted from here. */
export const folderDeletable = (folder: WebShelfFolder) => !folder.truncated && folder.items.length === folder.count;

type Notify = (text: string, undo?: () => void) => void;

/** A file in the trash, as Undo needs it: its entry, its title for notices, its shelf path to name it when it can't come back. */
export interface ShelfTrashedEntry { id: string; title: string; path: string }

/** Undo, and the notices kept until dismissed: one per trash id (a put-back that failed, a quarantined file) or per failed delete. */
export function useRestore(mutator: ShelfMutator | undefined, notify: Notify, refresh: () => void) {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  const [stuck, setStuck] = useState<StuckNotice[]>([]);
  const keep = useCallback((notice: StuckNotice) => setStuck((current) => {
    const at = current.findIndex((n) => n.id === notice.id);
    return at < 0 ? [...current, notice] : current.map((n, i) => i === at ? notice : n);
  }), []);
  const dismissStuck = useCallback((id: string) => setStuck((current) => current.filter((n) => n.id !== id)), []);
  /** True when it is back; otherwise a notice naming the file, with Try again for that file, says so. */
  const restoreOne = useCallback(async (entry: ShelfTrashedEntry): Promise<boolean> => {
    if (!mutator?.bootstrap) return false;
    try {
      await mutate("/shelf/restore", "POST", { id: entry.id }, mutator.bootstrap, mutator.refresh);
      dismissStuck(entry.id);
      return true;
    } catch (error) {
      const text = error instanceof ApiError && error.code === "shelf_name_taken" ? t("error.restoreTaken", { path: entry.path, agent }) : t("error.restore", { path: entry.path, agent });
      keep({ key: Date.now(), id: entry.id, text, retry: () => void restoreOne(entry).then((back) => { if (back) { notify(t("toast.restored", { title: entry.title })); refresh(); } }) });
      return false;
    }
  }, [mutator, notify, refresh, t, agent, keep, dismissStuck]);
  const restore = useCallback(async (entry: ShelfTrashedEntry) => {
    if (await restoreOne(entry)) notify(t("toast.restored", { title: entry.title }));
    refresh();
  }, [restoreOne, notify, refresh, t]);
  /**
   * One after another; one notice for those back. A folder deleted whole is made first: a file put back
   * would make it too, but one that had no files has nothing else to bring it back.
   */
  const restoreMany = useCallback(async (trashed: readonly ShelfTrashedEntry[], folder?: string) => {
    let made = false;
    if (folder !== undefined && mutator?.bootstrap) {
      try { await mutate("/shelf/folder", "POST", { name: folder }, mutator.bootstrap, mutator.refresh); made = true; }
      catch (error) { made = error instanceof ApiError && error.code === "shelf_folder_exists"; if (!made) keep({ key: Date.now(), id: `folder:${folder}`, text: t("error.folderBack", { name: folder, agent }) }); }
    }
    let back = 0;
    for (const entry of trashed) if (await restoreOne(entry)) back++;
    if (folder !== undefined && made && back === trashed.length) notify(t("toast.restoredFolder", { name: folder }));
    else if (back) notify(t("toast.restoredMany", { count: back }));
    refresh();
  }, [restoreOne, notify, refresh, t, agent, keep, mutator]);
  const quarantined = useCallback((id: string, path: string, unmarked: boolean) =>
    keep({ key: Date.now(), id, text: unmarked ? t("error.unverified", { path, agent }) : t("error.quarantined", { path, agent }) }), [keep, t, agent]);
  return { restore, restoreMany, quarantined, keep, stuck, dismissStuck };
}

/**
 * Deletes what the dialog asked about. One file: a refusal is thrown, for the dialog to say. More, or a
 * folder: every file is tried; what went has one notice with Undo for all of it, what did not is named
 * in a notice kept until dismissed, and the dialog closes. `gone`: the paths now in the trash.
 */
export function useShelfDelete({ mutator, notify, refresh, restore, restoreMany, quarantined, keep, gone }: {
  mutator: ShelfMutator | undefined; notify: Notify; refresh: () => void;
  restore: (entry: ShelfTrashedEntry) => Promise<void>; restoreMany: (trashed: readonly ShelfTrashedEntry[], folder?: string) => Promise<void>;
  quarantined: (id: string, path: string, unmarked: boolean) => void; keep: (notice: StuckNotice) => void;
  gone: (items: readonly WebShelfItem[], folder?: string) => void;
}) {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  /** The file's trash entry; null when the server quarantined what it moved (a notice says where). */
  const trashOne = useCallback(async (item: WebShelfItem): Promise<WebShelfTrashed | null> => {
    if (!mutator?.bootstrap) throw new ApiError(0, "unavailable");
    try { return (await mutate<{ trashed: WebShelfTrashed }>("/shelf/file", "DELETE", { name: shelfPath(item), updatedAt: item.updatedAt, confirm: true }, mutator.bootstrap, mutator.refresh)).trashed; }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== "shelf_file_quarantined") throw error;
      quarantined(error.detail.trashId ?? "", error.detail.trashPath ?? "shelf/.trash", error.detail.reason === "unverified");
      return null;
    }
  }, [mutator, quarantined]);
  return useCallback(async ({ items, folder }: ShelfDeleteTarget, progress: (done: number) => void) => {
    if (!folder && items.length === 1) {
      const item = items[0]!;
      const trashed = await trashOne(item);
      if (trashed) { gone([item]); notify(t("toast.deleted", { title: item.title }), () => void restore({ id: trashed.id, title: item.title, path: shelfPath(item) })); }
      refresh();
      return;
    }
    const { went, failed, set } = await trashEach(items, trashOne, progress);
    if (went.length) gone(went.map((w) => w.item));
    const undo = went.length ? () => void restoreMany(went) : undefined;
    let folderGone = false;
    if (folder && !failed.length && !set && mutator?.bootstrap) {
      try { await mutate("/shelf/folder", "DELETE", { name: folder.name, confirm: true }, mutator.bootstrap, mutator.refresh); folderGone = true; }
      catch (error) {
        // What already went can come back from here.
        const text = `${t("error.folderKept", { name: folder.name, why: folderKeptWhy(error, t, agent) })}${went.length ? ` ${t("error.folderUndo", { count: went.length })}` : ""}`;
        keep({ key: Date.now(), id: `folder:${folder.name}`, text, ...undo ? { undo } : {} });
      }
    }
    if (folderGone) { gone([], folder!.name); notify(t("toast.deletedFolder", { name: folder!.name }), () => void restoreMany(went, folder!.name)); }
    else if (went.length) notify(t("toast.deletedMany", { count: went.length }), undo);
    if (failed.length) keep({ key: Date.now(), id: `delete:${Date.now()}`, text: t("error.deleteSome", { names: failed.map((f) => `“${f.title}”`).join(", ") }) });
    refresh();
  }, [trashOne, gone, notify, restore, restoreMany, refresh, keep, mutator, t, agent]);
}

/** What deleting files one after another came to; `set`: how many the server set aside (each with its own notice). */
interface Trashing { went: Array<ShelfTrashedEntry & { item: WebShelfItem }>; failed: WebShelfItem[]; set: number }

/** Each file in turn, counting each as it is done. */
async function trashEach(items: readonly WebShelfItem[], trashOne: (item: WebShelfItem) => Promise<WebShelfTrashed | null>, progress: (done: number) => void): Promise<Trashing> {
  const done: Trashing = { went: [], failed: [], set: 0 };
  for (const item of items) {
    try { const trashed = await trashOne(item); if (trashed) done.went.push({ id: trashed.id, title: item.title, path: shelfPath(item), item }); else done.set++; }
    catch { done.failed.push(item); }
    progress(done.went.length + done.failed.length + done.set);
  }
  return done;
}

/** Why a folder emptied from here stays: only "not empty" means something unlisted is in it; anything else is said as it is. */
function folderKeptWhy(error: unknown, t: TFunction<"shelf">, agent: string): string {
  if (!(error instanceof ApiError) || error.status === 0) return t("error.folderWhy.offline");
  if (error.code === "shelf_folder_not_empty") return t("error.folderWhy.notEmpty", { agent });
  if (error.status === 401 || error.status === 403) return t("error.folderWhy.denied");
  return error.status === 404 ? t("error.folderWhy.gone") : t("error.folderWhy.server");
}

/** The file itself, saved under its name (a fetch, as the routes want; one at a time for several). */
export async function downloadShelfFile(item: WebShelfItem): Promise<void> {
  const response = await fetch(shelfFileUrl(shelfPath(item)), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
  if (!response.ok) throw new Error(String(response.status));
  saveBlob(await response.blob(), item.name);
}
