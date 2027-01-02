/** A page says it is in use every 30 seconds; one not heard from for this long is not. */
export const PRESENCE_TTL_MS = 45_000;

/**
 * Is the owner at the web UI right now? Each open page reports itself
 * (`web/src/presence.ts`). In memory: after a restart nobody is, so a
 * notification is sent rather than missed.
 */
export class WebPresence {
  private readonly activeAt = new Map<string, number>();

  private observed = false;
  onReturn?: () => void;

  /** No signal from a client that does not report presence is not an absence. */
  away(): boolean { return this.observed && !this.active(); }

  constructor(private readonly now: () => number = Date.now) {}

  report(page: string, active: boolean): void {
    const returning = active && this.away();
    this.observed = true;
    for (const [key, at] of this.activeAt) if (!this.fresh(at)) this.activeAt.delete(key);
    if (active) this.activeAt.set(page, this.now());
    else this.activeAt.delete(page);
    if (returning) this.onReturn?.();
  }

  active(): boolean {
    return [...this.activeAt.values()].some((at) => this.fresh(at));
  }

  private fresh(at: number): boolean {
    return this.now() - at < PRESENCE_TTL_MS;
  }
}
