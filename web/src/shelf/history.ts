import { shelfHash, shelfRouteOf } from "./route.js";

/**
 * The Shelf's history: an item opened from the list is a step over the list's
 * entry, marked in `history.state` (so it holds across a remount, a resize
 * past the split), and closing it, Back, or the page's own back button all
 * land on the list. Back never leaves the Shelf from an item opened here.
 */
type ShelfState = { shelfFromList?: true; shelfFolderFromTop?: true; shelfFromTop?: true; shelfTopList?: true } | null;
const stateOf = (): NonNullable<ShelfState> => (history.state as ShelfState) ?? {};
export const fromList = () => stateOf().shelfFromList === true;
/** An item over a folder's list that was itself a step over the top list (shelfFromTop): leaving the folder from it is two steps back. */
const folderFromTop = () => stateOf().shelfFolderFromTop === true;
/** A folder's item opened from the top list (Today, a type): the top list stays under it. */
export const topListState = () => stateOf().shelfTopList === true;
export const onList = () => shelfRouteOf(window.location.hash)?.name == null;
/** A folder opened from the top list is a step over it, as an item is over its list: its back button is Back. */
const fromTop = () => stateOf().shelfFromTop === true;
const currentFolder = () => shelfRouteOf(window.location.hash)?.folder ?? null;
/** A history.back() asked for and not yet arrived: a second close in the meantime (a click that bubbles to two handlers) does nothing. */
let backPending = false;
/** What to do once that Back has arrived (leaving a folder opened from a link, from one of its items). */
let afterBack: (() => void) | undefined;
window.addEventListener("popstate", () => { backPending = false; const then = afterBack; afterBack = undefined; then?.(); });

function setShelfHash(name: string | null, how: "push" | "replace", state: ShelfState, folder: string | null) {
  if (how === "push") history.pushState(state, "", shelfHash(name, folder));
  else history.replaceState(state, "", shelfHash(name, folder));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/**
 * Opens an item over the list showing it (`listFolder`: the folder whose list
 * that is; null for the top list, which can show a folder's file too). From
 * an item's own link (no list behind it), the list is put in its entry first.
 */
export function openShelfItem(name: string, folder: string | null, listFolder: string | null) {
  const route = shelfRouteOf(window.location.hash);
  if (route?.name === name && route.folder === folder) return;
  const overTop = listFolder === null && folder !== null;
  const over = (state: NonNullable<ShelfState>): ShelfState => ({ ...state, ...(overTop ? { shelfTopList: true as const } : {}) });
  const listOf = (r: typeof route) => r && (r.name === null ? r.folder : topListState() ? null : r.folder);
  // A change of pick: still one step, over the same list as before.
  if (!onList() && fromList() && listOf(route) === listFolder) {
    setShelfHash(name, "replace", over(folderFromTop() ? { shelfFromList: true, shelfFolderFromTop: true } : { shelfFromList: true }), folder);
    return;
  }
  if (!onList() || listOf(route) !== listFolder) setShelfHash(null, "replace", null, listFolder);
  setShelfHash(name, "push", over(listFolder !== null && fromTop() ? { shelfFromList: true, shelfFolderFromTop: true } : { shelfFromList: true }), folder);
}

/** Closes the open item onto its list (the folder's, inside one). */
export function closeToList() {
  if (backPending || onList()) return;
  if (fromList()) { backPending = true; history.back(); return; }
  setShelfHash(null, "replace", null, currentFolder());
}

/** Opens a folder over the top list. */
export function enterFolder(folder: string) {
  if (backPending || currentFolder() === folder) return;
  setShelfHash(null, "push", { shelfFromTop: true }, folder);
}

/**
 * Leaves the open folder for the top list, whether its list or one of its
 * items (beside the list, on a wide screen) is showing: back over the steps
 * taken into it, so no entry of the folder is left ahead in the history; the
 * top list in its place where the folder was not opened from it (a link).
 */
export function leaveFolder() {
  if (backPending || currentFolder() === null) return;
  if (onList()) {
    if (fromTop()) { backPending = true; history.back(); return; }
    setShelfHash(null, "replace", null, null);
    return;
  }
  if (fromList()) {
    backPending = true;
    if (folderFromTop()) { history.go(-2); return; }
    afterBack = () => setShelfHash(null, "replace", null, null);
    history.back();
    return;
  }
  setShelfHash(null, "replace", null, null);
}
