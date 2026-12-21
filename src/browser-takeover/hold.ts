/**
 * While a takeover is live, the agents keep their hands off ego: every
 * session's shell calls naming `ego-browser` are refused
 * (src/agent/browser-takeover-guard.ts). One per daemon, like the takeover.
 */
let held: string | undefined;

/** The space under takeover, or undefined when none is. */
export function setTakeoverHold(space: string | undefined): void {
  held = space;
}

/** Why a browser command is refused now, or null. */
export function takeoverHoldDenial(): string | null {
  return held === undefined ? null
    : `The owner is operating the browser right now (a browser takeover of task space "${held}"), so ego-browser commands are refused until it ends. Wait for the <tomo-event type="browser-takeover"> before using the browser again.`;
}
