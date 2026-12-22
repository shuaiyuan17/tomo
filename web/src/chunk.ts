/**
 * Lazy chunks that survive a restart, a dropped network, or a page older than the bundle
 * (src/web/kept-assets.ts). React.lazy keeps a rejection for good, and WebKit remembers a failed module
 * URL for the page's life, so retries are not enough: a final ChunkLoadError gets one reload (safe-reload.ts).
 */
export class ChunkLoadError extends Error {
  constructor(cause: unknown) { super(undefined, { cause }); }
}

/** What the server says of itself: this page's build, another one, or nothing (down, restarting, refusing). */
export type ServerBuild = "same" | "other" | "down";

const ENTRY = /\/assets\/index-[\w-]+\.js/;
const PROBE_TIMEOUT_MS = 5_000;

/** Whether index.html still names the entry script this page runs. */
export async function serverBuild(): Promise<ServerBuild> {
  try {
    const response = await fetch("/", { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!response.ok) return "down";
    const served = ENTRY.exec(await response.text())?.[0];
    if (!served) return "down";
    const own = [...document.querySelectorAll("script[src]")].map((script) => ENTRY.exec(script.getAttribute("src") ?? "")?.[0]).find(Boolean);
    return !own || own === served ? "same" : "other";
  } catch { return "down"; }
}

/** Between tries while the server answers; the number of them is how often one is made. */
const ANSWERED_DELAYS_MS = [300, 1_000, 2_000];
/** Between tries while it does not, then DOWN_LAST_DELAY_MS each time: a restart takes seconds, and there is nothing better to do than wait for it. */
const DOWN_DELAYS_MS = [500, 1_000, 2_000];
const DOWN_LAST_DELAY_MS = 4_000;
const sleep = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });

/** `loaded()`: the module once it has arrived, for lazy-view.ts. `once()`: one try, for a view nobody waits for yet. */
export type Chunk<T> = (() => Promise<T>) & { loaded: () => T | undefined; once: () => Promise<T> };

/**
 * `load`, tried again: for as long as the server is down, and a few times
 * once it answers (once only when it runs another build: the chunk is kept or
 * it is gone). Calls while one is under way share it; a failure is not kept.
 */
export function chunk<T>(load: () => Promise<T>, deps: { build: () => Promise<ServerBuild>; sleep: (ms: number) => Promise<void> } = { build: serverBuild, sleep }): Chunk<T> {
  let pending: Promise<T> | undefined, arrived: T | undefined;
  const once = async (): Promise<T> => arrived = await load();
  const attempt = async (): Promise<T> => {
    let answered = 0, down = 0;
    for (;;) {
      try { return await once(); }
      catch (error) {
        const build = await deps.build();
        if (build === "down") { await deps.sleep(DOWN_DELAYS_MS[down++] ?? DOWN_LAST_DELAY_MS); continue; }
        const wait = ANSWERED_DELAYS_MS[answered++];
        if (wait === undefined || (build === "other" && answered > 1)) throw new ChunkLoadError(error);
        await deps.sleep(wait);
      }
    }
  };
  return Object.assign(() => pending ??= attempt().finally(() => { pending = undefined; }), { loaded: () => arrived, once });
}
