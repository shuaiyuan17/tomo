/**
 * While a takeover is live, the agents keep their hands off ego: every
 * session's shell calls naming `ego-browser` are refused
 * (src/agent/browser-takeover-guard.ts), and agent CLI tasks start no turn
 * (src/agent/acp/backend.ts). One per daemon, like the takeover.
 */
let held: string | undefined;
let waiting: Array<() => void> = [];

/** The space under takeover, or undefined when none is. */
export function setTakeoverHold(space: string | undefined): void {
  held = space;
  if (space !== undefined) return;
  const wake = waiting;
  waiting = [];
  for (const fn of wake) fn();
}

/** Why a browser command is refused now, or null. */
export function takeoverHoldDenial(): string | null {
  return held === undefined ? null
    : `The owner is operating the browser right now (a browser takeover of task space "${held}"), so ego-browser commands are refused until it ends. Wait for the <tomo-event type="browser-takeover"> before using the browser again.`;
}

/** Resolves once no takeover holds the browser (at once when none does). */
export function takeoverReleased(): Promise<void> {
  return held === undefined ? Promise.resolve() : new Promise((resolve) => { waiting.push(resolve); });
}
