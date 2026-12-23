/**
 * Enter-to-send that respects IMEs. WebKit fires `compositionend` before the keydown of the confirming
 * Enter (isComposing=false), so the guard's own flag outlives it: it clears on the next task, or as a key
 * comes up (a busy page can run a timer after the next key press, and that Enter is a real one).
 * isComposing and keyCode 229 also block sending.
 */
export interface EnterKey { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number }

export function createCompositionGuard(defer: (fn: () => void) => void = (fn) => { setTimeout(fn, 0); }) {
  let composing = false;
  let ended = false;
  let generation = 0;
  return {
    start() { composing = true; ended = false; generation++; },
    end() { ended = true; const at = ++generation; defer(() => { if (at === generation) composing = false; }); },
    keyUp() { if (ended) composing = false; },
    /** True when this keydown should send the message (not Shift+Enter, not part of an IME composition). */
    shouldSubmit(event: EnterKey): boolean {
      if (event.key !== "Enter" || event.shiftKey) return false;
      return !(event.isComposing || event.keyCode === 229 || composing);
    },
  };
}
