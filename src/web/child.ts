import { statSync } from "node:fs";
import { join } from "node:path";
import { WebData, type WebDataOptions } from "./data.js";
import { clearPartialUploads, sweepUploads, uploadsDir } from "./uploads.js";
import { keepAssets, keptAssetsDir } from "./kept-assets.js";
import { startWebHttp } from "./http.js";
import { LinkPreviews } from "./link-preview/service.js";
import { MachineMonitor } from "../machine/monitor.js";
import { systemSource } from "../machine/source.js";
import { MachineSessions } from "./machine-sessions.js";
import { macScreenSource, ScreenLoop } from "./screen.js";
import { egoBridgeLauncher, TakeoverHost } from "./takeover.js";
import { rpcTimeoutMs, WebError, type EventEnvelope, type Rpc } from "./protocol.js";
import { loadWebToken, writeWebAccessLinks } from "./token-store.js";
import { setUnreadableReporter } from "./sdk-transcript.js";
import { cleanLogin, pairingOptions, RepeatLimiter } from "./tailnet-pairing.js";

interface Init { type: "init"; options: WebDataOptions & { port: number; assetsDir: string; tomoHome: string; externalOrigin?: string; tailnetPairing?: boolean; tailnetOwner?: string; uploadsEnabled?: boolean; fileUploadsEnabled?: boolean;
  /** Test-only seam: multiplies every RPC deadline (default 1), so a real-process stall test can run the 20 s one as 2 s. */
  rpcDeadlineScale?: number;
  /** Test-only seam: the command run in place of `ego-browser nodejs` for a takeover's bridge. */
  takeoverBridge?: string[] } }
type Message = Init | { type: "ping" } | { type: "event"; value: EventEnvelope }
  | { type: "result"; id: number; value?: unknown; error?: { status: number; code: string } };
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
const subscribers = new Set<(event: EventEnvelope) => void>();
let sequence = 0;
let initialized = false;
let service: Awaited<ReturnType<typeof startWebHttp>> | undefined;
/** Pairing refusals reported to the daemon lately: each once a minute, at most 20 a minute. */
const pairRefusals = new RepeatLimiter(60_000);

function send(value: unknown) {
  if (!process.connected) throw new WebError(503, "daemon_disconnected");
  process.send!(value as object, (error: Error | null) => { if (error) process.exit(1); });
}

// A transcript the reader does not recognise is logged by the daemon (this
// process has no log): enumerated fields only, never a path or file text.
setUnreadableReporter((report) => { try { send({ type: "transcript_unreadable", ...report }); } catch { /* daemon gone */ } });

/** A package without its built UI would serve 404s while reporting itself up. */
class AssetsMissing extends Error {}
/** Only a page that is not there is missing; one that cannot be read fails the start as anything else does. */
function hasIndexHtml(assetsDir: string): boolean {
  try { return statSync(join(assetsDir, "index.html")).isFile(); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

/** A rebuild may still be writing its files when its index.html is first served. */
const NEW_BUNDLE_SETTLE_MS = 2_000;
let keeping = Promise.resolve();
/** For pages still open after an upgrade; best effort, as without a copy they reload. */
function keepBundle({ assetsDir, tomoHome }: Init["options"]): void {
  keeping = keeping.then(() => keepAssets(assetsDir, keptAssetsDir(tomoHome))).catch(() => {});
}

process.on("message", (value: Message) => {
  if (value.type === "ping") { send({ type: "pong" }); return; }
  if (value.type === "event") {
    for (const subscriber of subscribers) {
      try { subscriber(value.value); } catch { /* Per-client isolation. */ }
    }
    return;
  }
  if (value.type === "result") {
    const item = pending.get(value.id);
    if (!item) return;
    pending.delete(value.id);
    clearTimeout(item.timer);
    if (value.error) item.reject(new WebError(value.error.status, value.error.code));
    else item.resolve(value.value);
    return;
  }
  if (value.type !== "init" || initialized) return;
  initialized = true;
  let accessToken: string;
  void Promise.resolve().then(() => {
    if (!hasIndexHtml(value.options.assetsDir)) throw new AssetsMissing();
    accessToken = loadWebToken(value.options.tomoHome, () => send({ type: "token_created" }));
    // Uploads never sent expire; sweep at start and every few minutes (also on each upload).
    clearPartialUploads(uploadsDir(value.options.tomoHome));
    sweepUploads(uploadsDir(value.options.tomoHome));
    setInterval(() => sweepUploads(uploadsDir(value.options.tomoHome)), 5 * 60_000).unref();
    const data = new WebData(value.options);
    // Read the usage ledger into the Cost page's cache once the server is up,
    // so even the first visit only reads rows appended since.
    setTimeout(() => data.warmCost(), 2_000).unref();
    const { tomoHome, workspaceDir, backupDir, sdkSessionsDir } = value.options;
    const machineSessions = new MachineSessions(sdkSessionsDir, (ids) => data.machineSessions(ids));
    const machine = new MachineMonitor({
      source: systemSource(), daemonPid: process.ppid, webPid: process.pid,
      paths: [{ role: "data", path: tomoHome }, ...(workspaceDir ? [{ role: "workspace" as const, path: workspaceDir }] : []),
        ...(backupDir ? [{ role: "backup" as const, path: backupDir }] : [])],
      sessions: (pids) => machineSessions.of(pids),
    });
    machine.start();
    const rpc = (input: Rpc, timeoutMs = rpcTimeoutMs(input.method)): Promise<unknown> => {
      if (pending.size >= 32) return Promise.reject(new WebError(429, "rpc_limit"));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        // The daemon may still run it later (the late result is dropped above).
        const timer = setTimeout(() => { pending.delete(id); reject(new WebError(503, "daemon_timeout")); }, timeoutMs * (value.options.rpcDeadlineScale ?? 1));
        pending.set(id, { resolve, reject, timer });
        try { send({ type: "rpc", id, input }); }
        catch (err) { clearTimeout(timer); pending.delete(id); reject(err); }
      });
    };
    // macOS only: ego lite, the browser it drives, is a Mac app.
    const takeover = process.platform === "darwin" || value.options.takeoverBridge ? new TakeoverHost({
      launch: egoBridgeLauncher(value.options.takeoverBridge ? { command: value.options.takeoverBridge } : {}),
      report: async (id, result, url, label) => {
        const epoch = await rpc({ method: "epoch" }) as string;
        await rpc({ method: "takeover-finish", epoch, id, result, ...(url ? { url: url.slice(0, 8_192) } : {}), ...(label && /^p\d{1,4}$/.test(label) ? { label } : {}) });
      },
    }) : undefined;
    // The daemon closed a takeover this process still runs (its own deadline, a restart): the bridge stops.
    if (takeover) subscribers.add((event) => { if (event.event.type === "takeovers") takeover.daemonList(event.event.takeovers); });
    return startWebHttp(value.options.port, {
    accessToken,
    externalOrigin: value.options.externalOrigin,
    tailnetPairing: pairingOptions(value.options),
    onPaired: () => send({ type: "tailnet_paired" }),
    onPairRefused: ({ reason, login, cause }) => {
      // Limited here, before IPC: a burst of refused requests must not queue messages for the daemon.
      const clean = login === undefined ? undefined : cleanLogin(login);
      if (pairRefusals.fresh(JSON.stringify([reason, cause, clean]), performance.now())) send({ type: "tailnet_pair_refused", reason, login: clean, cause });
    },
    data, machine,
    linkPreviews: new LinkPreviews({ userAgent: "tomo-ai (+https://github.com/shuaiyuan17/tomo)" }),
    ...(value.options.uploadsEnabled !== false || value.options.fileUploadsEnabled === true ? { uploadsDir: uploadsDir(value.options.tomoHome),
      uploadKinds: { images: value.options.uploadsEnabled !== false, files: value.options.fileUploadsEnabled === true } } : {}),
    // Captured here, in the web process, so frames never cross the daemon IPC
    // and the daemon thread does no image work. Same user and GUI session as
    // the daemon (this process is its child), so the same Screen Recording grant.
    ...(process.platform === "darwin" ? { screen: new ScreenLoop(macScreenSource()) } : {}),
    ...(takeover ? { takeover } : {}),
    assetsDir: value.options.assetsDir, keptAssetsDir: keptAssetsDir(value.options.tomoHome), onNewBundle: () => { setTimeout(() => keepBundle(value.options), NEW_BUNDLE_SETTLE_MS).unref(); },
    subscribe(fn) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    rpc,
    });
  }).then((result) => {
    service = result;
    keepBundle(value.options);
    const origins = [`http://127.0.0.1:${result.port}`, ...(value.options.externalOrigin ? [value.options.externalOrigin] : [])];
    writeWebAccessLinks(value.options.tomoHome, origins.map((origin) => `${origin}/?t=${accessToken}`));
    send({ type: "ready", port: result.port, accessToken });
  })
    .catch((err: unknown) => {
      // Only an enumerated error crosses the process boundary, never a path,
      // request body, transcript, config value, or arbitrary exception text.
      const reason = err instanceof AssetsMissing ? "assets_missing" : (err as NodeJS.ErrnoException).code === "EADDRINUSE" ? "port_in_use" : "startup_failed";
      send({ type: "failed", reason });
      process.exit(1);
    });
});
process.on("disconnect", () => { void service?.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 250).unref(); });
process.on("SIGTERM", () => { void service?.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 250).unref(); });
process.on("uncaughtException", () => process.exit(1));
process.on("unhandledRejection", () => process.exit(1));
