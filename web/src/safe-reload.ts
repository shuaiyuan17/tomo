import { serverBuild } from "./chunk.js";

/**
 * One reload, when a part of the page cannot be loaded any more (chunk.ts):
 * the address keeps the view the owner was going to, and nothing they wrote
 * or attached may be lost. The chat composer hands its draft over to the next
 * page (`keepDraft`); whatever cannot be handed over holds the reload back,
 * and the view says "didn't load" with its Reload button, as it always did.
 */
const RELOADED_KEY = "tomo-chunk-reload";
const DRAFT_KEY = "tomo-draft-handoff";
/** At most one such reload in this time per tab: a chunk that stays broken must not reload the page for ever. */
export const RELOAD_EVERY_MS = 10 * 60_000;
const POLL_MS = 500;

/** The chat composer: whether a reload now would lose something of it, and its draft. */
export interface DraftKeeper { busy(): boolean; draft(): string }
let keeper: DraftKeeper | undefined;
export function keepDraft(value: DraftKeeper): () => void {
  keeper = value;
  return () => { if (keeper === value) keeper = undefined; };
}

/** The draft the page before a reload left, for the composer to start with. */
export function handedDraft(): string {
  try { return sessionStorage.getItem(DRAFT_KEY) ?? ""; } catch { return ""; }
}
export function clearHandedDraft(): void {
  try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* Nothing was handed over. */ }
}
/** Something unsent that lives neither in the chat composer nor in a text field says so here (true: hold the reload). */
const holds = new Set<() => boolean>();
export function holdReload(unsent: () => boolean): () => void { holds.add(unsent); return () => { holds.delete(unsent); }; }
const wouldLose = () => writing() || !!keeper?.busy() || [...holds].some((unsent) => unsent());

function handOver(): boolean {
  try {
    const draft = keeper?.draft() ?? "";
    if (draft) sessionStorage.setItem(DRAFT_KEY, draft); else sessionStorage.removeItem(DRAFT_KEY);
    return (sessionStorage.getItem(DRAFT_KEY) ?? "") === draft;
  } catch { return false; }
}

function reloadedLately(now: number): boolean {
  try {
    const at = Number(sessionStorage.getItem(RELOADED_KEY) ?? 0);
    return now - at < RELOAD_EVERY_MS && now >= at;
  } catch { return true; } // Cannot be counted: never on its own.
}

const NOT_TEXT = new Set(["button", "checkbox", "file", "hidden", "image", "radio", "range", "reset", "submit"]);
/** Something typed in a field other than the chat's own, or a field being used right now. */
function writing(): boolean {
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].filter((field) => !NOT_TEXT.has(field.type) && !field.readOnly);
  // (Going to another view hides the field; not every browser takes the focus off it then.)
  return fields.some((field) => (field === document.activeElement && field.getClientRects().length > 0) || (field.id !== "message" && field.value !== ""));
}

/** Reload on the owner's own press: the draft still goes along. */
export function reloadNow(): void {
  handOver();
  reload();
}
function reload(): void {
  // The old page still takes typing until the new one answers: what it has by then is what goes along.
  window.addEventListener("pagehide", () => { handOver(); }, { once: true });
  window.location.reload();
}

/**
 * Reloads the page as soon as nothing is lost by it. `onHeld`: it has to wait
 * or must not happen (the caller says so); it still follows when what held it
 * is over, until `signal` ends it (the view was left).
 */
export async function reloadWhenSafe(signal: AbortSignal, onScreen: () => boolean, onHeld: () => void): Promise<void> {
  if (reloadedLately(Date.now())) { onHeld(); return; }
  for (;;) {
    if (onScreen() && !wouldLose()) {
      // The server may have gone since: reloading then would leave the browser's error page.
      const up = await serverBuild() !== "down";
      if (signal.aborted) return;
      if (up && !wouldLose() && handOver()) {
        try { sessionStorage.setItem(RELOADED_KEY, String(Date.now())); } catch { onHeld(); return; }
        reload();
        return;
      }
    }
    onHeld();
    await new Promise<void>((done) => { setTimeout(done, POLL_MS); });
    if (signal.aborted) return;
  }
}
