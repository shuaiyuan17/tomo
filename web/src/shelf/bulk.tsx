import { useCallback, useState } from "react";
import type { WebBootstrap, WebShelfFolder, WebShelfItem, WebShelfTrashed } from "../../../src/web/protocol.js";
import { ApiError, mutate } from "../api.js";
import { useAgentName } from "../agent-name.js";
import { useTranslation } from "../i18n/index.js";
import { saveBlob } from "../message-body.js";
import { shelfPath } from "./route.js";
import { shelfFileUrl } from "./shared.js";
import type { ShelfStuckNotice } from "./item-actions.js";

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

/** Undo, and the notices kept until dismissed: one per trash id (a put-back that failed, a quarantined file) or per failed delete. */
export function useRestore(mutator: ShelfMutator | undefined, notify: Notify, refresh: () => void) {
  const { t } = useTranslation("shelf");
  const agent = useAgentName();
  const [stuck, setStuck] = useState<ShelfStuckNotice[]>([]);
  const keep = useCallback((notice: ShelfStuckNotice) => setStuck((current) => {
    const at = current.findIndex((n) => n.id === notice.id);
    return at < 0 ? [...current, notice] : current.map((n, i) => i === at ? notice : n);
  }), []);
  const dismissStuck = useCallback((id: string) => setStuck((current) => current.filter((n) => n.id !== id)), []);
  /** True when it is back; otherwise a notice with Try again says so. */
  const restoreOne = useCallback(async (id: string, title: string): Promise<boolean> => {
    if (!mutator?.bootstrap) return false;
    try {
      await mutate("/shelf/restore", "POST", { id }, mutator.bootstrap, mutator.refresh);
      dismissStuck(id);
      return true;
    } catch (error) {
      const text = error instanceof ApiError && error.code === "shelf_name_taken" ? t("error.restoreTaken", { agent }) : t("error.restore", { agent });
      keep({ key: Date.now(), id, text, retry: () => void restoreOne(id, title).then((back) => { if (back) { notify(t("toast.restored", { title })); refresh(); } }) });
      return false;
    }
  }, [mutator, notify, refresh, t, agent, keep, dismissStuck]);
  const restore = useCallback(async (id: string, title: string) => {
    if (await restoreOne(id, title)) notify(t("toast.restored", { title }));
    refresh();
  }, [restoreOne, notify, refresh, t]);
  /** One after another (a folder is made again by the first back in it); one notice for those back. */
  const restoreMany = useCallback(async (trashed: ReadonlyArray<{ id: string; title: string }>) => {
    let back = 0;
    for (const { id, title } of trashed) if (await restoreOne(id, title)) back++;
    if (back) notify(t("toast.restoredMany", { count: back }));
    refresh();
  }, [restoreOne, notify, refresh, t]);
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
  restore: (id: string, title: string) => Promise<void>; restoreMany: (trashed: ReadonlyArray<{ id: string; title: string }>) => Promise<void>;
  quarantined: (id: string, path: string, unmarked: boolean) => void; keep: (notice: ShelfStuckNotice) => void;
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
      if (trashed) { gone([item]); notify(t("toast.deleted", { title: item.title }), () => void restore(trashed.id, item.title)); }
      refresh();
      return;
    }
    const went: Array<{ id: string; title: string; item: WebShelfItem }> = [];
    const failed: WebShelfItem[] = [];
    let set = 0;
    for (const item of items) {
      try { const trashed = await trashOne(item); if (trashed) went.push({ id: trashed.id, title: item.title, item }); else set++; }
      catch { failed.push(item); }
      progress(went.length + failed.length + set);
    }
    if (went.length) gone(went.map((w) => w.item));
    const undo = went.length ? () => void restoreMany(went) : undefined;
    let folderGone = false;
    if (folder && !failed.length && !set && mutator?.bootstrap) {
      try { await mutate("/shelf/folder", "DELETE", { name: folder.name, confirm: true }, mutator.bootstrap, mutator.refresh); folderGone = true; }
      catch { keep({ key: Date.now(), id: `folder:${folder.name}`, text: t("error.folderNotEmpty", { name: folder.name, agent }) }); }
    }
    if (folderGone) { gone([], folder!.name); notify(t("toast.deletedFolder", { name: folder!.name }), undo); }
    else if (went.length) notify(t("toast.deletedMany", { count: went.length }), undo);
    if (failed.length) keep({ key: Date.now(), id: `delete:${Date.now()}`, text: t("error.deleteSome", { names: failed.map((f) => `“${f.title}”`).join(", ") }) });
    refresh();
  }, [trashOne, gone, notify, restore, restoreMany, refresh, keep, mutator, t, agent]);
}

/** The file itself, saved under its name (a fetch, as the routes want; one at a time for several). */
export async function downloadShelfFile(item: WebShelfItem): Promise<void> {
  const response = await fetch(shelfFileUrl(shelfPath(item)), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
  if (!response.ok) throw new Error(String(response.status));
  saveBlob(await response.blob(), item.name);
}
