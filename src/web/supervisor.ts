import { fork, type ChildProcess } from "node:child_process";
import type { WebSettingsAccess } from "../settings/web-settings.js";
import { existsSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WebChannel, WebLifecycle } from "../channels/web.js";
import type { WebDataOptions } from "./data.js";
import type { McpConnection, McpTool } from "../mcp/live-status.js";
import type { McpConfigEdit } from "../mcp/config-edit.js";
import { MAX_BUFFER_BYTES, rpcSchema, WebError, type WebMcpLive, type WebMcpEditResult, type WebMcpLoginCompleteResult, type WebMcpLoginResult, type WebMcpReconnectResult, type WebRestartResult, type WebSkillsLive, type GroupPolicyMoveInput, type GroupPolicySaveInput, type WebGroupPolicies, type WebGroupPolicySaveResult } from "./protocol.js";
import { validAccessToken } from "./access.js";
import { errorMessage } from "../error-text.js";
import { describeUnreadable } from "./sdk-transcript.js";
import { describePairRefusal } from "./tailnet-pairing.js";
import { writeWebStatus, type WebState, type WebStatusRecord } from "./status-file.js";

export type DiagnosticLevel = "info" | "warn" | "error";

export interface WebSupervisorOptions extends WebDataOptions {
  tomoHome: string;
  /** Image uploads are offered only when inbound images are kept (config saveInboundImages). */
  uploadsEnabled?: boolean;
  /** Other files are offered only when they are kept (config saveInboundFiles). */
  fileUploadsEnabled?: boolean;
  externalOrigin?: string;
  /** web.tailnetPairing / web.tailnetOwner (tailnet-pairing.ts). */
  tailnetPairing?: boolean;
  tailnetOwner?: string;
  port: number;
  assetsDir?: string;
  /** SDK-reported MCP connection state of live sessions, per daemon key. */
  mcpStatus?: () => Promise<Array<{ key: string; connections: McpConnection[] | null }>>;
  /** The `mcpServers` the daemon started with: entry digests and unset variables (config.ts). */
  mcpLoaded?: () => { fingerprints: Record<string, string>; missingEnv: Record<string, string[]> };
  /** The owner's OAuth sign-in of one server (Agent.startMcpLoginFromWeb / completeMcpLoginFromWeb). */
  mcpLogin?: { start: (server: string) => Promise<WebMcpLoginResult>; complete: (redirect: string) => Promise<WebMcpLoginCompleteResult> };
  /** Edit `mcpServers` in config.json for the owner (Agent.editMcpConfig). */
  mcpEdit?: (edit: McpConfigEdit) => WebMcpEditResult;
  /** The group permissions page (agent/group-policy-web.ts). */
  groupPolicyPage?: { view: () => Promise<WebGroupPolicies>; save: (id: string, input: GroupPolicySaveInput) => WebGroupPolicySaveResult; move: (id: string, input: GroupPolicyMoveInput) => WebGroupPolicySaveResult };
  /** Restart Tomo for the owner (Agent.restartFromWeb). */
  restart?: () => "restarting" | "busy" | "already-restarting" | "stopping" | "failed";
  /** The Study's Settings (settings/web-settings.ts). */
  settings?: WebSettingsAccess;
  /** Tomo's own OAuth state of the configured external servers (no secrets). */
  mcpOAuth?: () => WebMcpLive["oauth"];
  /** The skills the owner conversation's live session has loaded (undefined: none live; null: no answer). */
  skills?: () => Promise<WebSkillsLive | undefined>;
  /** Reconnect one MCP server on the owner conversation's live session. */
  mcpReconnect?: (server: string) => Promise<WebMcpReconnectResult["outcome"] | "busy">;
  /** A browser read the owner's sub-sessions: somebody is looking (Agent.subsessionsViewed). */
  subsessionsViewed?: () => void;
  diagnostic?: (message: string, level?: DiagnosticLevel) => void;
}
/** Internal timing/entry overrides allow real-process failure tests without
 * exposing executable paths or arbitrary process options in web config.
 * `maxRestarts` caps attempts for tests only; production retries forever. */
export interface SupervisorRuntime {
  childPath?: string; startupMs?: number; heartbeatMs?: number; maxRestarts?: number;
  baseBackoffMs?: number; maxBackoffMs?: number; healthyResetMs?: number;
  /** Test seams: process start, a monotonic clock, and the machine's load. */
  fork?: (entry: string, options: Parameters<typeof fork>[2]) => ChildProcess;
  now?: () => number;
  loadPerCpu?: () => number;
  /** How often a load-caused backoff looks for the load to have dropped. */
  loadCheckMs?: number;
  /** Test only: multiplies the web process's RPC deadlines (default 1). It scales rather
   *  than caps, so a child that ignored the deadline http.ts hands it would still show. */
  rpcDeadlineScale?: number;
}

/** Servers whose tools one `mcp-status` answer carries: bounds the answer with MAX_MCP_TOOLS per server. */
const MAX_MCP_TOOL_SERVERS = 64;

/** First retry delay; doubles per consecutive failure up to MAX_BACKOFF_MS. */
export const BASE_BACKOFF_MS = 500;
/** The web UI is never abandoned: a broken child is retried at least this often. */
export const MAX_BACKOFF_MS = 5 * 60 * 1000;
/** A child that has stayed up this long clears the consecutive-failure count. */
export const HEALTHY_RESET_MS = 5 * 60 * 1000;
/** Consecutive failures after which the supervisor reports, at error level, that
 *  it is backing off. Below this a crash is restarted quietly (warn). */
export const BACKOFF_ALERT_AFTER = 3;
/** Heartbeats without a pong after which the child is suspected (logged, not killed). */
export const SUSPECT_AFTER_BEATS = 5;
/** Heartbeats without a pong, at normal load, after which the child is killed. */
export const KILL_AFTER_BEATS = 15;
/** Upper bound of the load factor that stretches the startup and kill limits. */
export const MAX_LOAD_FACTOR = 8;
/** A failure at or above this load per CPU is put down to load: its backoff ends early once the load drops. */
export const BUSY_LOAD_PER_CPU = 2;
/** Load per CPU under which the machine counts as calm again. */
export const CALM_LOAD_PER_CPU = 1;
export const LOAD_CHECK_MS = 10_000;
/** Of one late heartbeat tick, at most this many beats are counted as the child's silence:
 *  the rest is time this daemon's own event loop was stalled, with any pong queued behind it. */
const MAX_CREDITED_BEATS = 2;
/** Wall-clock silence, as a multiple of the stretched limit, that reaps the child even if the daemon kept stalling. */
export const WALL_BOUND_FACTOR = 4;

function machineLoadPerCpu(): number { return loadavg()[0] / Math.max(1, availableParallelism()); }

export class WebSupervisor implements WebLifecycle {
  private child?: ChildProcess;
  private stopping = false;
  /** Consecutive failed starts/crashes; cleared after HEALTHY_RESET_MS of health. */
  private restarts = 0;
  private state: WebState = "stopped";
  private nextRetryAt: number | null = null;
  private lastError: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private healthyTimer?: ReturnType<typeof setTimeout>;
  private loadTimer?: ReturnType<typeof setInterval>;
  /** Load per CPU when the last failure was noted (the exit that follows may come after the load fell). */
  private failureLoad = 0;
  private portInUseReported = false;
  private unsubscribe?: () => void;
  private boundPort: number | null = null;
  private starting?: Promise<void>;

  constructor(private readonly channel: WebChannel, private readonly options: WebSupervisorOptions,
    private readonly runtime: SupervisorRuntime = {}) {}

  private now(): number { return (this.runtime.now ?? (() => performance.now()))(); }
  private loadPerCpu(): number {
    try { const load = (this.runtime.loadPerCpu ?? machineLoadPerCpu)(); return Number.isFinite(load) && load > 0 ? load : 0; }
    catch { return 0; }
  }
  /** How much longer than at rest a slow-but-alive child may take: the load per CPU, within [1, MAX_LOAD_FACTOR]. */
  private loadFactor(): number { return Math.min(Math.max(this.loadPerCpu(), 1), MAX_LOAD_FACTOR); }
  private clearRetry(): void {
    clearTimeout(this.timer); clearInterval(this.loadTimer);
    this.timer = undefined; this.loadTimer = undefined;
  }

  isServing(): boolean {
    return !this.stopping && this.state === "running" && this.child?.connected === true && this.child.exitCode === null;
  }

  status(): Omit<WebStatusRecord, "daemonPid" | "updatedAt"> {
    return {
      state: this.state, port: this.boundPort, targetPort: this.options.port, pid: this.child?.pid ?? null, restarts: this.restarts,
      nextRetryAt: this.nextRetryAt, lastError: this.lastError,
    };
  }
  start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.child && !this.stopping) return Promise.resolve();
    this.stopping = false;
    // A restart pending from an earlier failure would launch a second child
    // next to the one started here.
    this.clearRetry();
    this.nextRetryAt = null;
    this.restarts = 0;
    this.lastError = null;
    this.portInUseReported = false;
    this.starting = this.launch().catch((err: unknown) => { this.report(`Web UI unavailable (${errorMessage(err)}); messaging channels remain active.`); })
      .finally(() => { this.starting = undefined; });
    return this.starting;
  }
  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRetry();
    clearTimeout(this.healthyTimer);
    this.nextRetryAt = null;
    this.setState("stopped");
    this.unsubscribe?.();
    const child = this.child;
    this.child = undefined;
    this.boundPort = null;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 500);
      child.once("exit", () => { clearTimeout(kill); resolve(); });
      child.kill("SIGTERM");
    });
  }
  private report(message: string, level: DiagnosticLevel = "info"): void {
    try { this.options.diagnostic?.(message, level); } catch { /* logging is optional */ }
  }

  /** Publish the state for `tomo status` (best effort: it must not affect the UI). */
  private setState(state: WebState): void {
    this.state = state;
    try {
      writeWebStatus(this.options.tomoHome, { ...this.status(), daemonPid: process.pid, updatedAt: Date.now() });
    } catch { /* status reporting is optional */ }
  }

  /** Note why this attempt failed; the exit handler decides what happens next. */
  private fail(reason: string): void { this.lastError = reason; this.failureLoad = this.loadPerCpu(); }

  /**
   * Schedule the next start after a failure. Never gives up: the delay doubles
   * per consecutive failure and is capped at MAX_BACKOFF_MS, so a child that
   * missed its startup deadline under heavy load comes back once the load is
   * gone instead of staying dead until the daemon restarts. A failure under
   * heavy load also retries as soon as the load drops, not at the cap.
   */
  private scheduleRestart(): void {
    const cap = this.runtime.maxRestarts;
    if (cap !== undefined && this.restarts >= cap) {
      this.nextRetryAt = null;
      this.setState("failed");
      this.report("Web UI stopped after repeated failures; messaging channels remain active.", "error");
      return;
    }
    this.restarts++;
    const base = this.runtime.baseBackoffMs ?? BASE_BACKOFF_MS;
    const max = this.runtime.maxBackoffMs ?? MAX_BACKOFF_MS;
    const delay = Math.min(base * 2 ** (this.restarts - 1), max);
    this.nextRetryAt = Date.now() + delay;
    this.setState("backoff");
    const why = this.lastError ? ` Last failure: ${this.lastError}.` : "";
    const message = `Web UI down after ${this.restarts} consecutive failed start(s); retrying in ${formatDelay(delay)} (capped at ${formatDelay(max)}).${why}`;
    // Error level once, when quick restarts have stopped working; warn after
    // that so a long outage is visible without an error line every retry.
    this.report(message, this.restarts === BACKOFF_ALERT_AFTER ? "error" : "warn");
    const retry = () => {
      this.clearRetry();
      this.nextRetryAt = null;
      if (this.stopping || this.child) return;
      void this.launch().catch(() => this.report("Web UI restart failed.", "warn"));
    };
    this.clearRetry();
    this.timer = setTimeout(retry, delay);
    this.timer.unref();
    // A failure under heavy load is most likely the load's doing: retry as
    // soon as the load has dropped instead of sitting out a long backoff.
    const loadCheckMs = this.runtime.loadCheckMs ?? LOAD_CHECK_MS;
    if (delay > loadCheckMs && Math.max(this.failureLoad, this.loadPerCpu()) >= BUSY_LOAD_PER_CPU) {
      this.loadTimer = setInterval(() => {
        const load = this.loadPerCpu();
        if (load >= CALM_LOAD_PER_CPU) return;
        this.report(`Machine load dropped to ${load.toFixed(1)} per CPU; retrying the web UI now.`);
        retry();
      }, loadCheckMs);
      this.loadTimer.unref();
    }
  }

  private launch(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.setState("starting");
    const compiled = fileURLToPath(new URL("./child.js", import.meta.url));
    const entry = this.runtime.childPath ?? (existsSync(compiled) ? compiled : fileURLToPath(new URL("./child.ts", import.meta.url)));
    let child: ChildProcess;
    try {
      child = (this.runtime.fork ?? ((path, options) => fork(path, [], options)))(entry, {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        execArgv: ["--max-old-space-size=256", ...(entry.endsWith(".ts") ? ["--import", "tsx"] : [])],
        // Do not give the HTTP process bot tokens, API keys, SDK hooks, or the
        // live daemon log destination through its inherited environment. HOME
        // (USERPROFILE on Windows) is passed on: it is no secret, and without it `homedir()` in the child
        // falls back to the account's home, not the one the daemon resolved its
        // paths against (a test run's temp home, for one).
        env: { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LANG: process.env.LANG, TZ: process.env.TZ, TOMO_LOG_INLINE: "1", TOMO_LOG_FILE: "" },
      });
    } catch {
      // fork() can throw synchronously (EAGAIN under process pressure). That
      // is one more failed start, not a reason to stop retrying.
      this.fail("could not spawn the web process");
      this.scheduleRestart();
      return Promise.resolve();
    }
    this.child = child;
    let ipcBytes = 0;
    let activeRpc = 0;
    let finished = false;
    let ready = false;
    const heartbeatMs = this.runtime.heartbeatMs ?? 1_000;
    const startupMs = this.runtime.startupMs ?? 3_000;
    // Time is measured as this daemon saw it while responsive: see tick().
    let lastTick = this.now();
    let startupElapsed = 0;
    let silence = 0;
    let suspected = false;
    let reaped = false;
    /** Set by a tick that found the limit passed; a kill needs a second such tick. */
    let overdue = false;
    let pongs = 0;
    const launchedAt = lastTick;
    let lastAnswer = lastTick;
    const send = (value: object): void => {
      if (this.child !== child || !child.connected) return;
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (ipcBytes + bytes > MAX_BUFFER_BYTES) { child.kill("SIGKILL"); return; }
      ipcBytes += bytes;
      try { child.send(value, (err) => { ipcBytes -= bytes; if (err) child.kill("SIGKILL"); }); }
      catch { ipcBytes -= bytes; child.kill("SIGKILL"); }
    };
    this.unsubscribe?.();
    const unsubscribe = this.channel.events.subscribe((value) => send({ type: "event", value }));
    this.unsubscribe = unsubscribe;
    const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
    const loadText = () => `load ${this.loadPerCpu().toFixed(1)} per CPU`;

    return new Promise<void>((resolve) => {
      const settle = () => { if (finished) return; finished = true; resolve(); };
      /*
       * One watchdog tick. A slow child is told apart from a dead one by
       * these rules, each grounded in what a missed pong can mean:
       * - Only time this daemon was itself responsive counts. A tick that
       *   comes late means our own event loop stalled; the child's pong is
       *   then likely queued behind this very callback. At most
       *   MAX_CREDITED_BEATS of such a gap count against the child.
       * - A kill takes two consecutive ticks past the limit with no answer
       *   in between, and is then confirmed on setImmediate, after the I/O
       *   poll of that loop turn: a pong (or ready) that arrived while the
       *   daemon was stalled is queued behind the tick and read there, so
       *   it still saves the child.
       * - Silence first makes the child a suspect (logged); it is killed
       *   only after KILL_AFTER_BEATS, so a child that pauses for seconds
       *   but answers again is left alone.
       * - The kill and startup limits stretch with the machine's load
       *   (load per CPU, capped at MAX_LOAD_FACTOR): under load a live
       *   child is slow, while a really hung one is still reaped.
       * - Wall-clock time past WALL_BOUND_FACTOR times the limit counts as
       *   past the limit too, so a daemon that keeps stalling cannot put
       *   off reaping a hung child without end.
       * Startup is judged by "ready" alone: pongs prove a live event loop,
       * not a finished start.
       */
      const tick = () => {
        const at = this.now();
        const elapsed = Math.max(0, at - lastTick);
        lastTick = at;
        const credited = Math.min(elapsed, heartbeatMs * MAX_CREDITED_BEATS);
        if (elapsed - credited >= heartbeatMs * SUSPECT_AFTER_BEATS) {
          this.report(`Daemon event loop stalled for ${seconds(elapsed)} (${loadText()}); not counted against the web UI.`);
        }
        if (reaped) return;
        // `past`: over the limit by responsive time; `wallPast`: over the
        // wall-clock bound. `stillDue` re-checks that no answer came since.
        const judge = (past: boolean, wallPast: boolean, stillDue: () => boolean, onReap: () => void) => {
          if (!past && !wallPast) { overdue = false; return; }
          if (!overdue) { overdue = true; return; }
          // Decide after this loop turn's I/O poll: an answer that arrived
          // during a stall is queued behind this very tick and is read there.
          setImmediate(() => {
            if (reaped || this.child !== child || !stillDue()) return;
            reaped = true;
            onReap();
            child.kill("SIGKILL");
          });
        };
        if (!ready) {
          // Also after a "failed" report: a child that said so but hangs
          // instead of exiting is reaped by the same deadline.
          startupElapsed += credited;
          const limit = startupMs * this.loadFactor();
          judge(startupElapsed > limit, at - launchedAt > limit * WALL_BOUND_FACTOR, () => !ready, () => {
            if (finished) return;
            this.fail("startup timed out");
            this.report(`Web UI startup timed out after ${seconds(startupElapsed)} (${loadText()}).`, "warn");
            settle();
          });
          if (!reaped) send({ type: "ping" });
          return;
        }
        silence += credited;
        const wall = at - lastAnswer;
        const killAfter = heartbeatMs * KILL_AFTER_BEATS * this.loadFactor();
        const seen = pongs;
        judge(silence > killAfter, wall > killAfter * WALL_BOUND_FACTOR, () => pongs === seen, () => {
          this.fail(`heartbeat missed for ${seconds(silence)} (${loadText()})`);
          this.report(`Web UI did not answer heartbeats for ${seconds(silence)} (${seconds(wall)} wall clock, ${loadText()}); restarting it.`, "warn");
        });
        if (!reaped && !overdue && !suspected && silence > heartbeatMs * SUSPECT_AFTER_BEATS) {
          suspected = true;
          this.report(`Web UI has not answered heartbeats for ${seconds(silence)} (${loadText()}); allowing up to ${seconds(killAfter)} before restarting it.`, "warn");
        }
        if (!reaped) send({ type: "ping" });
      };
      const heartbeat = setInterval(tick, heartbeatMs);
      heartbeat.unref();
      child.on("message", (raw: unknown) => {
        if (!raw || typeof raw !== "object" || this.child !== child) return;
        const value = raw as Record<string, unknown>;
        // Any message proves the child's event loop runs, not only a pong:
        // an RPC that a backlog delivers ahead of its pong counts as well.
        if (suspected) this.report(`Web UI answered again after ${seconds(silence)} without a heartbeat.`);
        silence = 0; suspected = false; lastAnswer = this.now(); pongs++;
        if (ready) overdue = false;
        if (value.type === "pong") return;
        if (value.type === "token_created") { this.report("Web access token created or replaced; use the new access link."); return; }
        if (value.type === "tailnet_paired") {
          this.report("Web access token given to a device signed in to Tailscale as the owner (web.tailnetPairing). To revoke: stop Tomo, remove web-token, restart.");
          return;
        }
        if (value.type === "tailnet_pair_refused") {
          const line = describePairRefusal(value);
          // The web process already limits these (each refusal once a minute, at most 20 a minute).
          if (line) this.report(line, "warn");
          return;
        }
        if (value.type === "transcript_unreadable") { const line = describeUnreadable(value); if (line) this.report(line, "warn"); return; }
        if (value.type === "ready" && typeof value.port === "number" && validAccessToken(value.accessToken)) {
          // Too late: the startup deadline already gave up on (and killed) this child.
          if (finished) return;
          ready = true; silence = 0; overdue = false; lastAnswer = this.now();
          this.boundPort = value.port;
          const recovered = this.restarts;
          this.lastError = null;
          this.portInUseReported = false;
          this.setState("running");
          if (recovered >= BACKOFF_ALERT_AFTER) this.report(`Web UI recovered after ${recovered} consecutive failed start(s).`);
          // Consecutive failures are forgotten only after a period of health,
          // so a child that crashes right after "ready" still backs off.
          clearTimeout(this.healthyTimer);
          this.healthyTimer = setTimeout(() => {
            if (this.child === child && !this.stopping) { this.restarts = 0; this.setState("running"); }
          }, this.runtime.healthyResetMs ?? HEALTHY_RESET_MS);
          this.healthyTimer.unref();
          this.report(`Web UI: http://127.0.0.1:${value.port}/?t=${value.accessToken}`);
          if (this.options.externalOrigin) this.report(`Web UI via Tailscale Serve: ${this.options.externalOrigin}/?t=${value.accessToken}`);
          this.report(`For the private access link, run \`tomo web\` (it is also in ${join(this.options.tomoHome, "web-access.log")}).`);
          settle();
          return;
        }
        if (value.type === "failed") {
          const portInUse = value.reason === "port_in_use";
          this.fail(portInUse ? "port in use" : "child reported a startup failure");
          // A busy port is retried too (whatever holds it may go away), but
          // it is reported at error level straight away: it usually needs a
          // config change.
          // Error level once per outage, not on every capped retry.
          this.report(portInUse ? "Web UI port is in use; choose another web.port and restart." : "Web UI could not start.",
            portInUse && !this.portInUseReported ? "error" : "warn");
          if (portInUse) this.portInUseReported = true;
          settle();
          return;
        }
        if (value.type !== "rpc" || !Number.isSafeInteger(value.id)) return;
        const id = value.id as number;
        const parsed = rpcSchema.safeParse(value.input);
        const failure = (status: number, code: string) => send({ type: "result", id, error: { status, code } });
        if (!parsed.success) { failure(400, "invalid_rpc"); return; }
        if (activeRpc >= 32) { failure(429, "rpc_limit"); return; }
        activeRpc++;
        const run = async () => {
          const input = parsed.data;
          if (input.method === "snapshot") {
            const result = { snapshot: this.channel.snapshot(), replay: input.cursor ? this.channel.events.after(input.cursor) : null };
            // An overflowing replay is a gap, not a reason to kill a healthy
            // child. Leave room for the IPC envelope around the snapshot.
            if (Buffer.byteLength(JSON.stringify(result)) > MAX_BUFFER_BYTES - 1024) result.replay = null;
            return result;
          }
          if (input.method === "epoch") return this.channel.events.epoch;
          if (input.method === "request") return this.channel.request(input.requestId);
          if (input.method === "compact") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.requestCompact();
          }
          if (input.method === "task") return this.channel.task(input.sessionId, input.taskId, input.output, input.command ?? false);
          if (input.method === "context-events") return this.channel.contextEvents(input.sessionId);
          if (input.method === "mcp-status") {
            const live = await this.options.mcpStatus?.() ?? [];
            // Each server's tools once (the first session that lists them), not per session.
            const tools = new Map<string, McpTool[]>();
            const sessions = live.flatMap((entry) => {
              const sessionId = this.channel.sessionIdFor(entry.key);
              if (!sessionId) return [];
              const connections = entry.connections?.map(({ tools: list, ...connection }) => {
                if (list?.length && !tools.has(connection.name) && tools.size < MAX_MCP_TOOL_SERVERS) tools.set(connection.name, list);
                return connection;
              }) ?? null;
              return [{ sessionId, connections }];
            });
            const loaded = this.options.mcpLoaded?.();
            const result: WebMcpLive = {
              sessions,
              oauth: this.options.mcpOAuth?.() ?? [],
              tools: [...tools].map(([server, list]) => ({ server, tools: list })),
              ...(loaded ? { loaded: loaded.fingerprints, missingEnv: loaded.missingEnv } : {}),
            };
            return result;
          }
          if (input.method === "skills") {
            const live = await this.options.skills?.();
            const result: WebSkillsLive = live === undefined ? "none" : live;
            return result;
          }
          if (input.method === "mcp-reconnect") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.mcpReconnect) throw new WebError(503, "service_unavailable");
            const outcome = await this.options.mcpReconnect(input.server);
            // Never under a running turn: the owner retries after the reply.
            if (outcome === "busy") throw new WebError(409, "session_busy");
            const result: WebMcpReconnectResult = { outcome };
            return result;
          }
          if (input.method === "mcp-login" || input.method === "mcp-login-complete") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.mcpLogin) throw new WebError(503, "service_unavailable");
            return input.method === "mcp-login" ? this.options.mcpLogin.start(input.server) : this.options.mcpLogin.complete(input.redirect);
          }
          if (input.method === "mcp-edit") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.mcpEdit) throw new WebError(503, "service_unavailable");
            return this.options.mcpEdit(input.edit);
          }
          if (input.method === "group-policies") {
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.groupPolicyPage) throw new WebError(503, "service_unavailable");
            return this.options.groupPolicyPage.view();
          }
          if (input.method === "group-policy-save" || input.method === "group-policy-move") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.groupPolicyPage) throw new WebError(503, "service_unavailable");
            return input.method === "group-policy-save" ? this.options.groupPolicyPage.save(input.id, input.input) : this.options.groupPolicyPage.move(input.id, input.input);
          }
          if (input.method === "settings") {
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.settings) throw new WebError(503, "service_unavailable");
            return this.options.settings.view();
          }
          if (input.method === "setting-save") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.settings) throw new WebError(503, "service_unavailable");
            return this.options.settings.save(input.key, input.value, input.from);
          }
          if (input.method === "restart") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            if (!this.channel.ownerId) throw new WebError(409, "owner_setup_required");
            if (!this.options.restart) throw new WebError(503, "service_unavailable");
            const outcome = this.options.restart();
            if (outcome === "busy") throw new WebError(409, "session_busy");
            if (outcome === "stopping" || outcome === "failed") throw new WebError(503, "service_unavailable");
            const result: WebRestartResult = { outcome };
            return result;
          }
          if (input.method === "usage") return this.channel.usage(input.refresh);
          if (input.method === "stop") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.stopOwnerTurn();
          }
          if (input.method === "task-action") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.taskAction(input.sessionId, input.taskId, input.action);
          }
          if (input.method === "model") return this.channel.model(input.sessionId);
          if (input.method === "voice") return this.channel.voiceSettings();
          if (input.method === "subsessions") { this.options.subsessionsViewed?.(); return this.channel.subsessionList(input.query); }
          if (input.method === "subsession") { this.options.subsessionsViewed?.(); return this.channel.subsession(input.id); }
          if (input.method === "subsession-message") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.messageSubsession(input.id, input.input);
          }
          if (input.method === "subsession-done") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.markSubsessionDone(input.id, input.input);
          }
          if (input.method === "home") return this.channel.home();
          if (input.method === "home-snapshot") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.homeSnapshot(input.snapshot);
          }
          if (input.method === "credential-submit") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.submitCredential(input.id, input.input);
          }
          if (input.method === "permission-revoke") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.revokePermission(input.grantId);
          }
          if (input.method === "permission-decide") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.decidePermission(input.id, input.decision);
          }
          if (input.method === "voice-language") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.setVoiceLanguage(input.language);
          }
          if (input.method === "model-switch") {
            if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
            return this.channel.switchModel(input.sessionId, input.model, input.from);
          }
          if (input.epoch !== this.channel.events.epoch) throw new WebError(409, "epoch_changed");
          if (input.method === "dismiss") return this.channel.resolveInterrupted(input.requestId, "dismissed");
          return this.channel.receive(input.input);
        };
        void run().then((result) => send({ type: "result", id, value: result }), (err: unknown) => {
          if (err instanceof WebError) failure(err.status, err.code);
          else failure(503, "service_unavailable");
        }).finally(() => { activeRpc--; });
      });
      // Runs once per child, from "exit" or from a spawn failure — after which
      // Node does not promise an "exit" event at all.
      let gone = false;
      const onGone = () => {
        if (gone) return;
        gone = true;
        unsubscribe();
        clearInterval(heartbeat);
        settle();
        if (this.child !== child) return;
        this.child = undefined; this.boundPort = null;
        clearTimeout(this.healthyTimer);
        if (this.stopping) return;
        if (!this.lastError) this.fail("process exited");
        this.scheduleRestart();
      };
      child.once("error", () => {
        this.fail("process unavailable");
        this.report("Web UI process unavailable.", "warn");
        // No pid: the spawn itself failed and no "exit" will follow.
        if (child.pid === undefined) onGone();
        else child.kill("SIGKILL");
        settle();
      });
      child.once("exit", onGone);
      const { sessionsDir, sdkSessionsDir, owner, port, tomoHome, externalOrigin, tailnetPairing, tailnetOwner, workspaceDir, cronDbPath, backupDir, todoLimits, agentName, locale, uploadsEnabled, fileUploadsEnabled, linkPreviewGroups } = this.options;
      send({ type: "init", options: { sessionsDir, sdkSessionsDir, owner, port, tomoHome, externalOrigin, tailnetPairing, tailnetOwner, workspaceDir, cronDbPath, backupDir, todoLimits, agentName, locale, uploadsEnabled, fileUploadsEnabled, linkPreviewGroups,
        assetsDir: this.options.assetsDir ?? fileURLToPath(new URL("../../dist/web-assets/", import.meta.url)),
        ...(this.runtime.rpcDeadlineScale !== undefined ? { rpcDeadlineScale: this.runtime.rpcDeadlineScale } : {}) } });
    });
  }
}

function formatDelay(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}
