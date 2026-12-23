/** Shares the web UI with the owner's devices via Tailscale Serve; the one changing step runs only after a yes. */
import { execFile, spawn } from "node:child_process";
import { isEnoent } from "../fs-utils.js";
import { TAILSCALE_COMMANDS } from "../web/tailnet-pairing.js";

export type TailscaleRunner = (command: string, args: string[]) => Promise<string>;

/** Where to look for the CLI. TOMO_TAILSCALE_CLI names one place instead (an unusual install, or a test's fake). */
export function tailscaleCommands(env: NodeJS.ProcessEnv = process.env): string[] {
  const own = env.TOMO_TAILSCALE_CLI?.trim();
  return own ? [own] : [...TAILSCALE_COMMANDS];
}

/** The Mac app's binary acts as the CLI only with SHLVL set (see tailscaleStatus). */
function cliEnv(): NodeJS.ProcessEnv {
  return { ...process.env, SHLVL: process.env.SHLVL || "1" };
}

const QUIET_TIMEOUT_MS = 5_000;

/** Bounded on its own clock: a CLI that ignores SIGTERM can't stall doctor (execFile's timeout waits for the exit). */
export const runTailscaleQuietly: TailscaleRunner = (command, args) => new Promise((resolve, reject) => {
  const child = execFile(command, args, { timeout: QUIET_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: cliEnv() }, (error, stdout) => {
    clearTimeout(deadline);
    if (error) reject(Object.assign(error, { stdout: String(stdout ?? "") })); else resolve(String(stdout));
  });
  const deadline = setTimeout(() => {
    child.kill("SIGKILL");
    reject(new Error(`${command} ${args.join(" ")} did not answer`));
  }, QUIET_TIMEOUT_MS + 1_000);
  deadline.unref();
});

/** Run with the terminal attached (Serve may print a link to enable HTTPS and wait). Resolves to the exit code. */
export function runTailscaleInteractive(command: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env: cliEnv() });
    child.once("error", () => resolve(1));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

type TailscaleCli =
  | { kind: "ok"; command: string; statusJson: string }
  | { kind: "missing" }
  | { kind: "failed" };

/** The first place whose `tailscale status --json` answers with JSON. */
async function findTailscale(run: TailscaleRunner = runTailscaleQuietly, commands: readonly string[] = tailscaleCommands()): Promise<TailscaleCli> {
  let ran = false;
  for (const command of commands) {
    try {
      const out = await run(command, ["status", "--json"]);
      JSON.parse(out);
      return { kind: "ok", command, statusJson: out };
    } catch (error) {
      // `tailscale status` exits non-zero when logged out, still printing JSON.
      const stdout = (error as { stdout?: unknown }).stdout;
      if (typeof stdout === "string" && stdout.trim().startsWith("{")) {
        try { JSON.parse(stdout); return { kind: "ok", command, statusJson: stdout }; } catch { /* not JSON */ }
      }
      if (!isEnoent(error)) ran = true;
    }
  }
  return ran ? { kind: "failed" } : { kind: "missing" };
}

export interface TailscaleState {
  backendState: string;
  /** This machine's MagicDNS name, without the trailing dot. */
  host: string | null;
  login: string | null;
}

export function parseTailscaleStatus(json: string): TailscaleState {
  const s = JSON.parse(json) as {
    BackendState?: unknown;
    Self?: { DNSName?: unknown; UserID?: unknown; Tags?: unknown };
    User?: Record<string, { LoginName?: unknown }>;
  };
  const dns = typeof s.Self?.DNSName === "string" ? s.Self.DNSName.replace(/\.$/, "") : "";
  // A tagged node has no owning user (its UserID is the tagged-devices placeholder).
  const tagged = Array.isArray(s.Self?.Tags) && s.Self.Tags.length > 0;
  const user = !tagged && s.Self?.UserID !== undefined ? s.User?.[String(s.Self.UserID)] : undefined;
  return {
    backendState: typeof s.BackendState === "string" ? s.BackendState : "Unknown",
    host: dns.endsWith(".ts.net") ? dns : null,
    login: typeof user?.LoginName === "string" ? user.LoginName : null,
  };
}

export interface ServeRoute {
  /** Where `https://<host>/` is sent, if anywhere: a proxy target, or a description of another handler (files, text). */
  proxy: string | null;
  /** Only by a foreground `tailscale serve` (gone when that command stops). */
  foregroundOnly: boolean;
  /** Funnel (the public internet) is on for `<host>:443`. */
  funnel: boolean;
}

/** What `tailscale serve status --json` says about `https://<host>/`. */
export function serveRouteFor(json: string, host: string): ServeRoute {
  type Handler = { Proxy?: unknown; Path?: unknown; Text?: unknown };
  type Cfg = { Web?: Record<string, { Handlers?: Record<string, Handler> }>; AllowFunnel?: Record<string, unknown>; Foreground?: Record<string, Cfg> };
  const describe = (h: Handler | undefined): string | null => {
    if (!h) return null;
    if (typeof h.Proxy === "string") return h.Proxy;
    if (typeof h.Path === "string") return `the files at ${h.Path}`;
    if (h.Text !== undefined) return "a fixed text reply";
    return "another handler";
  };
  // Nothing configured: `{}`, or (some versions) a line of text instead of JSON.
  const text = json.trim();
  const root = (text.startsWith("{") ? JSON.parse(text) : {}) as Cfg;
  const key = `${host}:443`;
  const background = describe(root.Web?.[key]?.Handlers?.["/"]);
  let foreground: string | null = null;
  let funnel = root.AllowFunnel?.[key] === true;
  for (const cfg of Object.values(root.Foreground ?? {})) {
    foreground ??= describe(cfg.Web?.[key]?.Handlers?.["/"]);
    if (cfg.AllowFunnel?.[key] === true) funnel = true;
  }
  return { proxy: background ?? foreground, foregroundOnly: background === null && foreground !== null, funnel };
}

/** Does a Serve proxy target mean this machine's loopback port `port`? */
export function proxyIsPort(proxy: string | null, port: number): boolean {
  if (!proxy) return false;
  const text = /^\d+$/.test(proxy) ? `http://127.0.0.1:${proxy}` : /^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
  try {
    const url = new URL(text);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      && Number(url.port || 80) === port && (url.pathname === "/" || url.pathname === "");
  } catch {
    return false;
  }
}

async function readServeRoute(command: string, host: string, run: TailscaleRunner = runTailscaleQuietly): Promise<ServeRoute> {
  return serveRouteFor(await run(command, ["serve", "status", "--json"]), host);
}

// ---------------------------------------------------------------------------
// `tomo web --tailscale`
// ---------------------------------------------------------------------------

export interface TailscaleSetupDeps {
  port: number;
  webEnabled: boolean;
  externalOrigin: string | null;
  tailnetPairing: boolean;
  /** web.tailnetOwner: who pairing trusts instead of the login that owns this Mac's node. */
  tailnetOwner: string | null;
  run: TailscaleRunner;
  runInteractive: (command: string, args: string[]) => Promise<number>;
  commands: readonly string[];
  /** Ask yes/no; null when the person cancelled, or nobody can answer (not a terminal). */
  confirm: (message: string) => Promise<boolean | null>;
  /** --yes: the person already agreed to change Tailscale's settings. */
  assumeYes: boolean;
  saveExternalOrigin: (origin: string) => void;
  daemonRunning: () => boolean;
  /** The running daemon's web UI is serving (web-status.json, written by that daemon). */
  webServing: () => boolean;
  /** Restart Tomo; true when it came back. */
  restart: () => Promise<boolean>;
  /** The access links in web-access.log. */
  accessLinks: () => string[];
  out: (line: string) => void;
  err: (line: string) => void;
}

export async function runTailscaleSetup(d: TailscaleSetupDeps): Promise<number> {
  if (!d.webEnabled) {
    d.err("The web UI is off, so there is nothing to share. Set web.enabled to true in ~/.tomo/config.json, run `tomo restart`, then run this again.");
    return 1;
  }
  const ready = await readyTailscale(d);
  if (typeof ready === "string") { d.err(ready); return 1; }
  const { command, host, login } = ready;
  const origin = `https://${host}`;
  const target = `http://127.0.0.1:${d.port}`;
  let route: ServeRoute;
  try {
    route = await readServeRoute(command, host, d.run);
  } catch {
    d.err("Couldn't read Tailscale Serve's settings (`tailscale serve status`). Check that Tailscale is up to date, then run this again.");
    return 1;
  }
  const refused = routeRefusal(route, origin, target, d.port);
  if (refused) { d.err(refused); return 1; }

  if (proxyIsPort(route.proxy, d.port)) d.out(`Tailscale Serve already sends ${origin} to Tomo (${target}).`);
  else if (!await startServing(d, command, host, origin, target)) return 1;

  const live = await makeLive(d, origin);
  d.out("");
  d.out(`Address for Tomo for iOS: ${origin}`);
  // The same owner the daemon's pairing trusts (src/web/tailnet-pairing.ts).
  const owner = d.tailnetOwner ?? login;
  if (d.tailnetPairing && owner) {
    d.out(`Pairing: on your iPhone, sign in to Tailscale as ${owner}; Tomo for iOS then finds this Mac and pairs by itself.`);
  } else if (d.tailnetPairing) {
    d.out("Pairing by Tailscale login needs to know who you are: this Mac is a tagged node with no owner. Set web.tailnetOwner to your Tailscale login, or pair by hand.");
  } else {
    d.out("Pairing by Tailscale login is off (web.tailnetPairing is false): enter the address and the access link by hand.");
  }
  const link = live ? d.accessLinks().find((l) => l.startsWith(`${origin}/`)) : undefined;
  if (link) {
    d.out(`To pair by hand, paste this access link (it's your private key to Tomo; don't share it): ${link}`);
  } else {
    d.out("To pair by hand: once Tomo runs with this address, `tomo web` prints its access link.");
  }
  return 0;
}

/** The CLI to run, this Mac's .ts.net name and its owner's login; or what to tell the person when Tailscale is not ready. */
async function readyTailscale(d: TailscaleSetupDeps): Promise<{ command: string; host: string; login: string | null } | string> {
  const cli = await findTailscale(d.run, d.commands);
  if (cli.kind === "missing") return "Tailscale isn't installed on this Mac. Install it (https://tailscale.com/download/mac, or `brew install --cask tailscale`), sign in, then run `tomo web --tailscale` again.";
  if (cli.kind === "failed") return "Tailscale is installed but its command line didn't answer. Open the Tailscale app (or run `tailscale status` to see why), then run this again.";
  const state = parseTailscaleStatus(cli.statusJson);
  if (state.backendState === "NeedsLogin" || state.backendState === "NeedsMachineAuth") {
    return "Tailscale is installed but not signed in. Open the Tailscale app and sign in (or run `tailscale up`), then run this again.";
  }
  if (state.backendState !== "Running") return `Tailscale isn't connected (it says "${state.backendState}"). Turn it on in the Tailscale app (or run \`tailscale up\`), then run this again.`;
  if (!state.host) return "This Mac has no Tailscale name ending in .ts.net. Turn on MagicDNS in the Tailscale admin console (DNS page), then run this again.";
  return { command: cli.command, host: state.host, login: state.login };
}

/** Why Tomo will not use or change the route Serve has now (Funnel, a terminal's serve, another target); undefined when it may. */
function routeRefusal(route: ServeRoute, origin: string, target: string, port: number): string | undefined {
  if (route.funnel) return `Tailscale Funnel is on for ${origin}: that puts it on the public internet, which Tomo doesn't support. Turn it off (\`tailscale funnel --https=443 off\`), then run this again.`;
  if (route.foregroundOnly && proxyIsPort(route.proxy, port)) {
    return `A \`tailscale serve\` running in a terminal sends ${origin} to Tomo, but only until it stops. Stop it (Ctrl-C in its terminal), then run this again to set it up for good.`;
  }
  if (!proxyIsPort(route.proxy, port) && route.proxy) {
    return `Tailscale Serve already sends ${origin} to ${route.proxy}, not to Tomo (${target}). Tomo won't replace it. If you don't need that any more, remove it with \`tailscale serve --https=443 off\`, then run this again.`;
  }
  return undefined;
}

/** Asks, then runs `tailscale serve --bg` and checks it took; false when nothing changed or it failed (said why). */
async function startServing(d: TailscaleSetupDeps, command: string, host: string, origin: string, target: string): Promise<boolean> {
  const ask = `Share Tomo with your tailnet? This runs \`tailscale serve --bg ${target}\`, which changes this Mac's Tailscale settings: your own devices on Tailscale can then open ${origin} (they still need Tomo's access key).`;
  const yes = d.assumeYes ? true : await d.confirm(ask);
  if (yes !== true) {
    d.err(yes === null && !d.assumeYes
      ? `Nothing changed. To go ahead, run \`tomo web --tailscale\` in a terminal and answer yes, or add --yes.`
      : "Nothing changed.");
    return false;
  }
  const code = await d.runInteractive(command, ["serve", "--bg", target]);
  let after: ServeRoute | null = null;
  try { after = await readServeRoute(command, host, d.run); } catch { /* reported below */ }
  if (code !== 0 || !after || !proxyIsPort(after.proxy, d.port) || after.foregroundOnly) {
    d.err(`Tailscale Serve wasn't set up${code !== 0 ? ` (tailscale exited with ${code})` : ""}. If it printed a link to turn on HTTPS for your tailnet, open it, then run this again.`);
    return false;
  }
  d.out(`Tailscale Serve: ${origin} → Tomo (${target})`);
  return true;
}

/** Saves the address and, when the running daemon does not take it yet, offers a restart. True when Tomo now accepts it. */
async function makeLive(d: TailscaleSetupDeps, origin: string): Promise<boolean> {
  const changed = d.externalOrigin !== origin;
  if (changed) {
    d.saveExternalOrigin(origin);
    d.out(d.externalOrigin
      ? `web.externalOrigin: ${d.externalOrigin} → ${origin}`
      : `web.externalOrigin set to ${origin}`);
  }
  // The running daemon uses the address once its web-access.log lists a link
  // for it (it writes the log at web startup): not when the config was saved
  // earlier and the restart declined.
  const running = d.daemonRunning();
  let live = running && !changed && d.webServing() && d.accessLinks().some((l) => l.startsWith(`${origin}/`));
  if (running && !live) {
    const restart = await d.confirm("Restart Tomo now so it accepts that address?");
    if (restart === true) live = await d.restart();
    if (!live) d.out("Run `tomo restart` so Tomo accepts the new address.");
  } else if (!running) {
    d.out("Tomo isn't running: `tomo start` starts it with this address.");
  }
  return live;
}

// ---------------------------------------------------------------------------
// `tomo doctor`
// ---------------------------------------------------------------------------

export type ServeObservation =
  | { kind: "unavailable" }
  | { kind: "ok"; host: string; route: ServeRoute };

/** Tailscale's view, for doctor: never fails, never changes anything. */
export async function observeServe(run: TailscaleRunner = runTailscaleQuietly, commands: readonly string[] = tailscaleCommands()): Promise<ServeObservation> {
  try {
    const cli = await findTailscale(run, commands);
    if (cli.kind !== "ok") return { kind: "unavailable" };
    const state = parseTailscaleStatus(cli.statusJson);
    if (state.backendState !== "Running" || !state.host) return { kind: "unavailable" };
    return { kind: "ok", host: state.host, route: await readServeRoute(cli.command, state.host, run) };
  } catch {
    return { kind: "unavailable" };
  }
}

export interface ServeFinding { status: "warn" | "fail"; detail: string; fix: string }

/** What doctor says about Serve and web.externalOrigin; null when there is nothing to say. */
export function serveFinding(o: ServeObservation, web: { enabled: boolean; port: number; externalOrigin: string | null }): ServeFinding | null {
  if (!web.enabled || o.kind !== "ok") return null;
  const origin = `https://${o.host}`;
  const toTomo = proxyIsPort(o.route.proxy, web.port);
  if (toTomo && o.route.funnel) {
    return { status: "fail", detail: `Tailscale Funnel puts ${origin} (Tomo's web UI) on the public internet`, fix: "Turn Funnel off: tailscale funnel --https=443 off" };
  }
  if (toTomo && !web.externalOrigin) {
    return {
      status: "warn",
      detail: `Tailscale Serve sends ${origin} to Tomo, but web.externalOrigin isn't set, so Tomo turns that address away (403 invalid_host): the iOS app says it finds no Tomo, or that the address is wrong`,
      fix: "Run `tomo web --tailscale`",
    };
  }
  if (toTomo && web.externalOrigin !== origin) {
    return { status: "warn", detail: `Tailscale Serve sends ${origin} to Tomo, but web.externalOrigin is ${web.externalOrigin}, so Tomo turns that address away`, fix: "Run `tomo web --tailscale`" };
  }
  if (!toTomo && web.externalOrigin === origin) {
    return {
      status: "warn",
      detail: o.route.proxy ? `web.externalOrigin is ${origin}, but Tailscale Serve sends it to ${o.route.proxy}, not to Tomo` : `web.externalOrigin is ${origin}, but Tailscale Serve doesn't send it to Tomo`,
      fix: "Run `tomo web --tailscale`",
    };
  }
  return null;
}
