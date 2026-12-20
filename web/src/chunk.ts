/**
 * Loading a lazy chunk so that a bad moment does not become a dead view.
 *
 * An `import()` fails when the daemon is restarting, when the network drops,
 * or when the page is older than the server's bundle and the server no longer
 * has its chunk (it keeps them for a while: src/web/kept-assets.ts). Nothing
 * else tries again: React.lazy keeps a rejection for good. And trying again
 * is not always enough: WebKit remembers a module whose own import failed, so
 * the same URL then fails for the life of the page although the file is there.
 * What is left after the retries is a ChunkLoadError, which safe-reload.ts
 * answers with one reload.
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

/**
 * `load`, tried again: for as long as the server is down, and a few times
 * once it answers (once only when it runs another build: the chunk is kept or
 * it is gone). Calls while one is under way share it; a failure is not kept.
 */
export function chunk<T>(load: () => Promise<T>, deps: { build: () => Promise<ServerBuild>; sleep: (ms: number) => Promise<void> } = { build: serverBuild, sleep }): () => Promise<T> {
  let pending: Promise<T> | undefined;
  const attempt = async (): Promise<T> => {
    let answered = 0, down = 0;
    for (;;) {
      try { return await load(); }
      catch (error) {
        const build = await deps.build();
        if (build === "down") { await deps.sleep(DOWN_DELAYS_MS[down++] ?? DOWN_LAST_DELAY_MS); continue; }
        const wait = ANSWERED_DELAYS_MS[answered++];
        if (wait === undefined || (build === "other" && answered > 1)) throw new ChunkLoadError(error);
        await deps.sleep(wait);
      }
    }
  };
  return () => pending ??= attempt().finally(() => { pending = undefined; });
}
