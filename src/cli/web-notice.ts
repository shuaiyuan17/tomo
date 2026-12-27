/**
 * The owner's one notice that the web UI did not come up at start: they may
 * otherwise only find out by opening a link that answers nothing.
 */
import type { WebSupervisor } from "../web/supervisor.js";
import type { ChannelHealth } from "../startup-report.js";
import { WEB_ASSETS_MISSING, WEB_PORT_IN_USE } from "../startup-errors.js";
import type { OwnerText } from "../i18n/index.js";

/**
 * How long the web process has to come up before the owner is told. The
 * supervisor's first retries (0.5, 1, 2 and 4 s apart) fit in it, so a port the
 * previous run is still letting go of (a restart) or a first launch that
 * missed its deadline under load is no alarm. The start does not wait for it.
 */
export const WEB_NOTICE_WAIT_MS = 10_000;

export interface WebNoticeDeps {
  web: Pick<WebSupervisor, "isServing" | "status" | "whenServing">;
  /** The web channel's health in the previous run's report. */
  before: ChannelHealth | undefined;
  /** This run's channels, as its report has them. */
  channels: () => Record<string, ChannelHealth>;
  /** The owner's notice for this failure (ownerT). */
  text: (failure: typeof WEB_PORT_IN_USE | typeof WEB_ASSETS_MISSING, port: number) => OwnerText;
  notify: (text: OwnerText) => Promise<boolean>;
  /** Why no notice went, for the log. */
  skipped: (why: string) => void;
  waitMs: number;
}

/**
 * Only when the web UI is still not serving after the wait, and then only for
 * the failures the owner must fix (a busy port, missing files; the others are
 * for `tomo status` and `tomo doctor`), judged by the last attempt's failure,
 * not the first: a first launch that missed its deadline under load can be
 * followed by a retry that finds the port taken. Once per outage (not again
 * when the previous run's report had it down for the same reason), and only
 * with another chat up to carry it (notifyOwner never sends one to the web UI).
 * Returns the cancel, for a stop during the wait.
 */
export function scheduleWebNotice(deps: WebNoticeDeps): () => void {
  const { web } = deps;
  if (web.isServing()) return () => {};
  const now = deps.channels().web;
  if (deps.before?.state === "down" && now?.state === "down" && deps.before.problem.reason === now.problem.reason) {
    deps.skipped("the previous run already had it down for the same reason");
    return () => {};
  }
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const served = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), deps.waitMs);
    timer.unref();
    void web.whenServing().then(() => resolve(true));
  });
  void served.then(async (up) => {
    clearTimeout(timer);
    if (up || cancelled || web.isServing()) return;
    const { lastError, targetPort } = web.status();
    if (lastError !== WEB_PORT_IN_USE && lastError !== WEB_ASSETS_MISSING) return;
    if (!Object.entries(deps.channels()).some(([name, h]) => name !== "web" && h.state === "up")) {
      deps.skipped("no other chat is up to carry it");
      return;
    }
    await deps.notify(deps.text(lastError, targetPort));
  });
  return () => { cancelled = true; clearTimeout(timer); };
}
