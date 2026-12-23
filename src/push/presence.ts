/** A page says it is in use every 30 seconds; one not heard from for this long is not. */
export const PRESENCE_TTL_MS = 45_000;

/**
 * Is the owner at the web UI right now? Each login's page reports itself
 * (`web/src/presence.ts`). In memory: after a restart nobody is, so a
 * notification is sent rather than missed.
 */
export class WebPresence {
  private readonly activeAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  report(login: string, active: boolean): void {
    for (const [key, at] of this.activeAt) if (!this.fresh(at)) this.activeAt.delete(key);
    if (active) this.activeAt.set(login, this.now());
    else this.activeAt.delete(login);
  }

  active(): boolean {
    return [...this.activeAt.values()].some((at) => this.fresh(at));
  }

  private fresh(at: number): boolean {
    return this.now() - at < PRESENCE_TTL_MS;
  }
}
