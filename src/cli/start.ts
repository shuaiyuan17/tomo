import { Command } from "commander";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { acquirePidFile, readPidFileRecord, releasePidFile } from "./pidfile.js";
import { SHUTDOWN_DEADLINE_MS } from "./service.js";
import { acquireMaintenanceLock, maintenanceLockPath, type MaintenanceLock } from "../db/lock.js";
import { getRunningPid } from "./status-info.js";
import { opencodeSignInMayBeOpen } from "../runtime/opencode/install.js";
import type { AllDeps } from "../all-deps.js";
import type { TomoConfig } from "../config.js";
import type { CronJob } from "../cron/types.js";
import { sleep } from "../sleep.js";
import { ownerSessionKey } from "../owner.js";
import type { HomeSubsession } from "../home/status-reducer.js";
import type { WebChannelOptions } from "../channels/web.js";
import type { WebSupervisorOptions } from "../web/supervisor.js";
import { readStartupReport, setupProblemKey, StartupReporter, startupReportPath, uncleanExit, uncleanExitToTell, type StartupReport, type UncleanExit } from "../startup-report.js";
import { explainStartupFailure, RELAUNCH_EXIT_CODE, RELAUNCH_ON_EXIT_ENV, runningUnderLaunchAgent, startupFailureExit, type StartupProblem } from "../startup-errors.js";

/**
 * What a daemon says when it cannot start because the maintenance lock is
 * taken. `signInOpen`: the OpenCode lock is held too, as a ChatGPT sign-in
 * (`tomo login openai`) holds it while it waits; then the sign-in is named,
 * since it is no "maintenance command" and may sit there ten minutes.
 */
export function maintenanceLockRefusal(lockPath: string, signInOpen: boolean): { line: string; reason: string } {
  const what = signInOpen
    ? "A ChatGPT sign-in (tomo login openai), or a maintenance command (tomo db repair / export, tomo backup restore),"
    : "A maintenance command (tomo db repair / export, tomo backup restore)";
  return {
    line: `${what} is running (${lockPath} is locked). Refusing to start until it finishes.`,
    reason: `${what} was running.`,
  };
}

const TOMO_HOME = defaultRuntimePaths.tomoHome;
const PID_FILE = defaultRuntimePaths.pidFile;
/** How long a starting daemon waits for a maintenance command to let go of the lock. */
const MAINTENANCE_LOCK_WAIT_MS = 5_000;
/** Held for the daemon's whole life; see acquireMaintenanceLock. */
let daemonMaintenanceLock: MaintenanceLock | null = null;
/** This daemon's startup report (startup-report.ts), once its pid file is claimed. */
let startupReporter: StartupReporter | null = null;
/** The report the previous start left, read before this one replaces it. */
let previousStartupReport: StartupReport | null = null;

/**
 * Record a failed start and decide its exit code (startupFailureExit): under
 * the LaunchAgent, the same setup problem a few starts in a row stops the
 * retries. The streak is carried in the report from start to start.
 */
async function endFailedStart(problem: StartupProblem): Promise<{ code: number; waitingForFix: boolean }> {
  const channels = startupReporter?.current().channels ?? {};
  const key = setupProblemKey(problem, channels);
  let plistRestartsOnlyFailures = false;
  if (problem.setup && runningUnderLaunchAgent()) {
    const { installedPlistRestartsOnlyFailures } = await import("./service.js");
    plistRestartsOnlyFailures = installedPlistRestartsOnlyFailures();
  }
  // Only starts launchd would retry count: a failed start from a terminal, or
  // under an old plist, neither adds to the streak nor continues it.
  const counted = problem.setup === true && plistRestartsOnlyFailures;
  const prev = previousStartupReport;
  const count = counted && prev?.state === "failed" && prev.setupStreak?.key === key ? prev.setupStreak.count + 1 : 1;
  const result = startupFailureExit(problem, { plistRestartsOnlyFailures, streak: count });
  const written = startupReporter?.ended("failed", problem, {
    waitingForFix: result.waitingForFix,
    ...(counted ? { setupStreak: { key, count } } : {}),
  }) ?? false;
  // Stop retrying only if status and doctor can say why; otherwise launchd
  // keeps retrying.
  if (result.waitingForFix && !written) return { code: 1, waitingForFix: false };
  return result;
}

export const startCommand = new Command("start")
  .description("Start Tomo")
  .option("-f, --foreground", "Run in foreground (default: background)")
  .action(async (opts) => {
    // cli.ts runs commander's synchronous `parse()`, so a rejection here would
    // be unhandled, which the process error handlers log and survive: a
    // half-started daemon (pid file held, no schedulers) would run forever.
    // Startup failure is fatal.
    try {
      if (opts.foreground) await startForeground();
      else await startDaemon();
    } catch (err) {
      const problem = explainStartupFailure(err);
      const { code, waitingForFix } = await endFailedStart(problem);
      if (waitingForFix) {
        // A setup problem under the LaunchAgent: exit 0 so launchd does not
        // relaunch it every 30 seconds (see startupFailureExit). The report
        // says why for `tomo status` / `tomo doctor`.
        const { exitProcess } = await import("../process-handlers.js");
        console.error(`Tomo could not start: ${problem.reason} It will not retry on its own; fix it, then run \`tomo restart\`.`);
        exitProcess(code);
      }
      const { raiseFatal } = await import("../process-handlers.js");
      raiseFatal(err, "startup");
    }
  });

type ConfigModule = typeof import("../config.js");
type Log = (typeof import("../logger.js"))["log"];
type Agent = InstanceType<(typeof import("../agent.js"))["Agent"]>;

/**
 * The foreground daemon, phase by phase. The order is load-bearing: the pid
 * file is claimed before any await, recovery (`agent.prepareOwner`, the
 * legacy cron import) runs before any channel ingests, and the schedulers
 * start only after `agent.start()`, since a job may fire the moment its
 * scheduler starts.
 */
async function startForeground(): Promise<void> {
  claimDaemon();

  // Before the config and agent imports, but after the synchronous pid-file
  // claim: a module-level throw or rejected import below happens before pino
  // exists, and Node's default output carries no marker. Upgraded to the real
  // logger (with the inbound-salvage hook) further down; installing twice
  // replaces the first.
  const { installBootstrapErrorHandlers, installProcessErrorHandlers } = await import("../process-handlers.js");
  installBootstrapErrorHandlers();

  const { cfg, envNotice } = await loadCheckedConfig();
  const { config } = cfg;
  await refuseNewerDatabase(config.dbPath);
  const { Agent } = await import("../agent.js");
  // The crash path's one salvage step; set once the agent exists.
  const salvage: { inbound: (() => void) | null } = { inbound: null };
  const log = await startLogging(cfg, envNotice, installProcessErrorHandlers, salvage);
  const { TelegramChannel } = await import("../channels/index.js");
  const { clearPartialFiles } = await import("../channels/inbound-storage.js");
  const { CronScheduler } = await import("../cron/scheduler.js");
  const { PetScheduler } = await import("../mcp/pet-scheduler.js");

  await prepareWorkspace(config, log);

  const agent = new Agent();
  agent.setChannelHealthListener((name, health) => startupReporter?.channel(name, health));
  // Owner notices, legacy adoption and the pre-created owner session entry,
  // before any channel can deliver a message.
  agent.prepareOwner();
  // The messages this daemon accepted and would now never answer are recorded
  // in the transcript even on the crash path.
  salvage.inbound = () => agent.recordUnprocessedInboundOnCrash();

  const inbound = await addMessagingChannels(agent, config, TelegramChannel, clearPartialFiles);
  const home = await createHome(config);
  const quota = await recordQuota(agent, config);
  // Optional UI failures must not become a messaging startup prerequisite.
  if (config.web?.enabled) {
    try { await addWebChannel({ agent, cfg, log, inbound, home, quota }); }
    catch (err) { log.warn({ err }, "Web UI unavailable; messaging channels remain active."); }
  }

  const cron = await openCron(config, log, home);
  const scheduler = new CronScheduler(agent, cron.store);
  const petScheduler = new PetScheduler(agent);
  const background = await startBackgroundWork(agent, config);
  const memoryVerify = await createMemoryVerify(agent, config);
  const diskGuard = await startDiskGuard(agent, config);
  const observers = await startObservers(agent, config, cron.jobsForReporting, background.continuity);

  stopOnSignal(log, agent, () => {
    quota.profiles?.stop();
    observers.activityLog?.stop();
    observers.metricsExporter?.stop();
    observers.watchServer.stop();
    home.service.stop();
    background.versionChecker.stop();
    background.rollupRunner.stop();
    // Bounded: an aborted check saves its verdicts and records itself interrupted first.
    const verifySettled = memoryVerify.stop();
    diskGuard.stop();
    background.continuity.stop();
    petScheduler.stop();
    inbound.voiceSynth.stopSweeping();
    scheduler.stop();
    return verifySettled;
  });

  await agent.start();
  scheduler.start();
  memoryVerify.start();
  petScheduler.start();
  observers.watchServer.start();
  startupReporter?.running();
  await tellUncleanExit(agent, log);
}

/**
 * Claim this process's pid file, startup report and maintenance lock, or exit.
 * Synchronous on purpose: two tomos would fight over Telegram polling, the
 * `imsg rpc` child, the metrics port and the session registry, and any await
 * before the claim reopens the window for a second one.
 */
function claimDaemon(): void {
  const acquired = acquirePidFile(PID_FILE);
  if (!acquired.ok) {
    console.error(
      acquired.holder === null
        ? `Could not make sure no other Tomo is running: ${PID_FILE} could not be read, or its lock (${PID_FILE}.lock) stayed busy. Another tomo process may be starting or stopping; refusing to start a second instance. Check \`tomo status\` and retry.`
        : `Tomo is already running (PID ${acquired.holder}). Refusing to start a second instance.`,
    );
    process.exit(1);
  }
  if (acquired.tookOverStale !== null) {
    console.error(`Removed a stale PID file left by PID ${acquired.tookOverStale} (no longer running); taking over.`);
  }
  // Release on every exit path, not just the signal handlers: the config
  // validation below can `process.exit(1)`, and our dead pid left on disk would
  // make the next start report a stale takeover of a daemon that never ran.
  process.on("exit", () => releasePidFile(PID_FILE));
  // What `tomo start` / `tomo status` read to say how this start went. The
  // previous report first: how many starts in a row failed the same way.
  previousStartupReport = readStartupReport(startupReportPath(TOMO_HOME));
  // The pid file is ours, so the run that wrote that report is gone: how it
  // ended is carried into this one, for `tomo status` and `tomo doctor`.
  startupReporter = new StartupReporter(startupReportPath(TOMO_HOME), process.pid, Date.now, uncleanExit(previousStartupReport));
  startupReporter.write();

  // Second, still before any await: the lock the maintenance commands
  // (`tomo db repair` / `db export`, `tomo backup restore`) take, so a daemon
  // launchd respawns meanwhile does not start under one. Held until this
  // process exits; the kernel releases it however that happens. Kept in a
  // module variable: an unreferenced lock object could be collected, and
  // closing its connection would let go of the lock. (`??=`: a second start in
  // one process, as in the start tests, already holds it.)
  daemonMaintenanceLock ??= acquireMaintenanceLock(maintenanceLockPath(TOMO_HOME), { waitMs: MAINTENANCE_LOCK_WAIT_MS });
  if (!daemonMaintenanceLock) {
    const refusal = maintenanceLockRefusal(maintenanceLockPath(TOMO_HOME), opencodeSignInMayBeOpen(TOMO_HOME));
    console.error(refusal.line);
    startupReporter?.ended("failed", { reason: refusal.reason, fix: "Wait for it to finish, then start Tomo again." });
    process.exit(1);
  }
}

/**
 * The config, checked before the heavy daemon modules load, so a fresh
 * install fails with a clear message instead of a module-load crash. A config
 * that does not pass ends the start here.
 */
async function loadCheckedConfig(): Promise<{ cfg: ConfigModule; envNotice: string | undefined }> {
  const cfg = await import("../config.js");
  const { assertConfigValid, assertAuthConfigured, assertChannelsConfigured, assertSetUp, configFileUnreadable, ignoredEnvOverridesNotice } = cfg;
  // An env override that is set but blank is ignored in favour of the config
  // file (config.ts envVar). Say so once, whichever way startup goes: nothing
  // else prints the effective values, and "set TELEGRAM_BOT_TOKEN" makes no
  // sense to someone whose shell already has `TELEGRAM_BOT_TOKEN=`.
  const envNotice = ignoredEnvOverridesNotice();
  try {
    assertSetUp();
    assertConfigValid();
    assertAuthConfigured();
    assertChannelsConfigured();
  } catch (err) {
    console.error((err as Error).message);
    if (envNotice) console.error(envNotice);
    // A config the person has to fix. Not when the file could not be read at
    // all (a disk error), nor when there is no config under the LaunchAgent
    // (only `tomo init` installs it, so the file is there; a home volume that
    // is not mounted yet is the likelier story): those may pass, so retry.
    const notSetUp = err instanceof Error && err.message.includes("Run `tomo init` first");
    const problem = { setup: !configFileUnreadable() && !notSetUp, reason: (err as Error).message };
    const { code } = await endFailedStart(problem);
    const { exitProcess } = await import("../process-handlers.js");
    exitProcess(code);
  }
  return { cfg, envNotice };
}

/**
 * A database a newer Tomo migrated (a rollback after an upgrade) ends the
 * start here, as a config the person has to fix does: every store would
 * refuse it, and a daemon that ran on regardless would keep nothing it was
 * told. Any other trouble opening it is left to the stores, which report a
 * damaged database to the owner themselves.
 */
async function refuseNewerDatabase(dbPath: string): Promise<void> {
  const { existsSync } = await import("node:fs");
  const { DbSchemaTooNewError, openTomoDb } = await import("../db/index.js");
  if (!existsSync(dbPath)) return;
  try {
    openTomoDb(dbPath, { readOnly: true }).close();
  } catch (err) {
    if (!(err instanceof DbSchemaTooNewError)) return;
    const problem = {
      setup: true,
      reason: `${dbPath} was written by a newer Tomo (schema version ${err.found}; this one reads up to ${err.supported}).`,
      fix: "Install the newer Tomo again (`npm install -g tomo-ai`), then `tomo restart`. To go back to this version, first export the data with the newer one (`tomo db export`).",
    };
    console.error(`${problem.reason} ${problem.fix}`);
    const { code } = await endFailedStart(problem);
    const { exitProcess } = await import("../process-handlers.js");
    exitProcess(code);
  }
}

/** The real logger, the config notices, and the process error handlers upgraded to it. */
async function startLogging(
  cfg: ConfigModule,
  envNotice: string | undefined,
  installProcessErrorHandlers: (typeof import("../process-handlers.js"))["installProcessErrorHandlers"],
  salvage: { inbound: (() => void) | null },
): Promise<Log> {
  const { config } = cfg;
  const { log, configureLogRotation } = await import("../logger.js");
  // Size rotation of tomo.log (config `logs`). Only the daemon rotates; a log
  // already over the limit is rotated right here.
  configureLogRotation({ maxBytes: config.logs.maxSizeMB * 1024 * 1024, keep: config.logs.keep });
  if (envNotice) log.info({ vars: [...cfg.ignoredEnvOverrideNames] }, envNotice);
  const retiredNotice = cfg.retiredConfigNotice();
  if (retiredNotice) log.warn({ keys: [...cfg.retiredConfigKeys] }, retiredNotice);
  const mcpEnvNotice = cfg.mcpMissingEnvNotice();
  if (mcpEnvNotice) log.warn({ mcpMissingEnv: cfg.mcpMissingEnvVars }, mcpEnvNotice);
  startupReporter?.mcpMissingEnv(cfg.mcpMissingEnvVars);
  await warnOnAutostartDrift(log);
  const previousExit = startupReporter?.current().previousExit;
  if (previousExit) log.warn({ previousExit }, "The previous run ended without a clean stop");

  // Upgrade the bootstrap handlers to pino, and give the exception path its
  // one salvage step, through a mutable holder: `agent` does not exist yet, and
  // a crash before it is assigned has nothing to salvage. See
  // src/process-handlers.ts for why a rejection is survived and an uncaught
  // exception is not.
  installProcessErrorHandlers({ logger: log, beforeExit: (err) => {
    startupReporter?.ended(startupReporter.current().state === "starting" ? "failed" : "crashed", explainStartupFailure(err));
    salvage.inbound?.();
  } });
  return log;
}

/** Directories, default files and bundled skills; stale restart requests dropped; an old cron jobs file brought into the database. */
async function prepareWorkspace(config: TomoConfig, log: Log): Promise<void> {
  // Also on upgrades that added directories.
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(config.workspaceDir, "tmp"), { recursive: true });
  mkdirSync(join(config.workspaceDir, "memory"), { recursive: true });
  mkdirSync(join(config.workspaceDir, "memory", "journal"), { recursive: true });
  mkdirSync(join(TOMO_HOME, "data", "cron"), { recursive: true });
  mkdirSync(join(TOMO_HOME, "logs"), { recursive: true });

  const { copyFileSync, existsSync: fileExists } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { dirname: dirnameFn } = await import("node:path");
  const { fileURLToPath: fileUrlFn } = await import("node:url");
  const __dirname = dirnameFn(fileUrlFn(import.meta.url));
  const defaultsDir = resolve(__dirname, "../../defaults");

  // Default workspace files, copied only when missing.
  for (const file of ["CONTINUITY.md"]) {
    const dest = join(config.workspaceDir, file);
    const src = join(defaultsDir, file);
    if (!fileExists(dest) && fileExists(src)) {
      copyFileSync(src, dest);
    }
  }

  // Bundled tomo- skills, always overwritten to pick up updates (rendered, so
  // the home skill's lists come from the scene format).
  const { syncBundledSkills } = await import("../workspace/bundled-skills.js");
  try { syncBundledSkills(join(defaultsDir, "skills"), join(config.workspaceDir, ".claude", "skills")); }
  catch (err) { log.warn({ err }, "Bundled skills could not be synced"); }

  // Drop restart requests that can no longer be honoured, before any session
  // can observe one: a request outlives a daemon that went away before its turn
  // ended (the usual case for a restart request).
  const { sweepStaleRestartRequests } = await import("../restart-request.js");
  // Each is a restart the owner was promised and will not get: warn for each.
  sweepStaleRestartRequests(undefined, undefined, (discarded) => {
    log.warn(
      {
        reason: discarded.reason,
        ...("request" in discarded
          ? { requestId: discarded.request.id, sessionKey: discarded.request.sessionKey, requestedAt: discarded.request.requestedAt }
          : {}),
      },
      "Swept a restart request that outlived its turn; no restart will happen for it",
    );
  });

  await importLegacyCron(config, log);
}

/**
 * Before anything can read or schedule cron jobs (the agent's owner adoption
 * and task links, the web process, the scheduler): bring an old
 * data/cron/jobs.json into the database. Only the daemon does this; other
 * processes refuse while such a file is waiting. A failure is logged and
 * leaves every cron surface refusing (CronStoreReadError), never empty.
 */
async function importLegacyCron(config: TomoConfig, log: Log): Promise<void> {
  const { importLegacyCronJobs } = await import("../cron/store.js");
  // A busy database (a CLI holding a write past the busy timeout) is
  // transient: retry for about half a minute, since giving up leaves every
  // job off until the next restart.
  const attempts = 6;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      importLegacyCronJobs(config.dbPath);
      break;
    } catch (err) {
      if (attempt === attempts) {
        log.error({ err }, "Could not import the cron jobs file into the database; scheduled tasks stay off until it can be");
        break;
      }
      log.warn({ err, attempt }, "Cron jobs import failed; retrying");
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

type Inbound = Awaited<ReturnType<typeof addMessagingChannels>>;

/** Voice in and out, and the Telegram and iMessage channels (the web one is added later, when it is on). */
async function addMessagingChannels(
  agent: Agent,
  config: TomoConfig,
  TelegramChannel: (typeof import("../channels/index.js"))["TelegramChannel"],
  clearPartialFiles: (typeof import("../channels/inbound-storage.js"))["clearPartialFiles"],
) {
  const imageStoreBaseDir = config.saveInboundImages ? config.workspaceDir : undefined;
  // A separate gate from images: the any-MIME store is path-only (the bytes are
  // not attached or sent to the API), so it costs disk only. Defaults to the
  // image setting in config.ts. `undefined` is what turns the store off in the
  // channel.
  const fileStoreBaseDir = config.saveInboundFiles ? config.workspaceDir : undefined;
  await clearPartialFiles(config.workspaceDir);

  // Voice messages are transcribed on this Mac (src/voice/), in the language
  // `voice.language` names at the time. The helper is built in the background
  // now so the first voice message does not wait; without the developer tools
  // nothing is built and no dialog opens (speech.ts).
  const { AppleSpeechEngine } = await import("../voice/speech.js");
  const { createVoiceTranscriber } = await import("../voice/inbound.js");
  const { createVoiceSettings } = await import("../voice/settings.js");
  const { createWebSettings } = await import("../settings/web-settings.js");
  const speechEngine = new AppleSpeechEngine({ tomoHome: config.tomoHome });
  const transcribeVoice = createVoiceTranscriber(speechEngine, () => config.voice.language);
  if (process.platform === "darwin") void speechEngine.binary();
  // ...and a voice message is answered with one too (src/voice/reply.ts).
  const { SayVoiceSynthesizer, createVoiceReplier } = await import("../voice/reply.js");
  const voiceSynth = new SayVoiceSynthesizer({ dir: join(config.tomoHome, "data", "voice-replies") });
  voiceSynth.startSweeping();
  agent.setVoiceReplier(createVoiceReplier(voiceSynth, () => config.voice));

  if (config.telegramToken) {
    agent.addChannel(new TelegramChannel(config.telegramToken, { imageStoreBaseDir, fileStoreBaseDir, transcribeVoice }));
  }

  if (config.imessageProvider === "imsg") {
    const { ImsgChannel } = await import("../channels/index.js");
    const { imessageChecksPath } = await import("../channels/imsg-self-echo.js");
    agent.addChannel(new ImsgChannel({
      cliPath: config.imsgCliPath,
      dbPath: config.imsgDbPath ?? undefined,
      imageStoreBaseDir,
      fileStoreBaseDir,
      transcribeVoice,
      // The name predates the imsg backend (chat.db GUIDs are the same across
      // backends). Do not rename it: existing installs keep the GUIDs of
      // already dispatched messages here.
      dedupeStorePath: join(config.tomoHome, "data", "imessage", "seen-message-guids.json"),
      cursorStorePath: join(config.tomoHome, "data", "imessage", "imsg-watch-cursor.json"),
      // Read at each use: `tomo config` may change the owner's handles.
      ownerHandles: () => config.owner?.imessage ?? [],
      checksStatePath: imessageChecksPath(config.tomoHome),
    }));
  }
  return { imageStoreBaseDir, fileStoreBaseDir, transcribeVoice, speechEngine, voiceSynth, createVoiceSettings, createWebSettings };
}

/** What the home draws that only later phases can supply: each starts empty and is replaced once its source exists. */
interface HomeFeeds {
  nextJob: () => number | undefined;
  subsessions: () => readonly HomeSubsession[];
  fill: () => number | undefined;
}

type Home = Awaited<ReturnType<typeof createHome>>;

/**
 * Tomo's home (src/home/): the scene store, the status the web UI draws, and
 * the picture broker home_check uses. The next job is read from the cron
 * store once it exists (`openCron`).
 */
async function createHome(config: TomoConfig) {
  const { HomeService, setHomeService } = await import("../home/service.js");
  const { PetStore } = await import("../mcp/pet-store.js");
  const feeds: HomeFeeds = { nextJob: () => undefined, subsessions: () => [], fill: () => undefined };
  const service = new HomeService({
    workspaceDir: config.workspaceDir,
    lastGoodPath: join(config.tomoHome, "data", "home", "last-good.json"),
    // The window's sky: only the city goes to wttr.in, as for the heartbeat.
    city: config.city,
    nextJobAt: () => feeds.nextJob(),
    subsessions: () => feeds.subsessions(),
    fill: () => feeds.fill(),
    petMood: () => { const pets = new PetStore(); const pet = pets.load(); return pet ? pets.computeMood(pet) : undefined; },
  });
  setHomeService(service);
  return { service, feeds };
}

type Quota = Awaited<ReturnType<typeof recordQuota>>;

/**
 * Quota history (usage/limits-log.ts): every SDK rate_limit_event, whatever
 * channel the turn came from. Recording only; it never throws.
 */
async function recordQuota(agent: Agent, config: TomoConfig) {
  const { limitsLogFor } = await import("../usage/limits-log.js");
  const { watchBus } = await import("../watch/bus.js");
  const { getSubscriptionProfileMonitor } = await import("../agent/subscription-profiles.js");
  const { profileUsageViews } = await import("../agent/profile-usage.js");
  const profiles = getSubscriptionProfileMonitor();
  const limitsLog = limitsLogFor(config.tomoHome);
  if (profiles) {
    // An SDK event carries no account identity on the bus. The monitor samples each named login itself.
    profiles.start(() => { void limitsLog.recordProfiles(profileUsageViews(profiles)); });
  } else {
    watchBus.subscribe((event) => { if (event.type === "sdk") void limitsLog.recordSignal(event.signal); });
  }
  // In single-account mode the gate takes its own usage read when the stored sample gets old.
  if (!profiles) {
    const { fetchUsage } = await import("../agent/usage.js");
    agent.setQuotaRefresh(async () => {
      // Settled only once the sample is in limits.ndjson: the gate reads the file right after.
      let written: Promise<void> | undefined;
      await fetchUsage({
        authMethod: config.auth.method,
        onData: (data) => { written = limitsLogFor(config.tomoHome).recordOAuthUsage(data); },
      });
      await written;
    });
  }
  return { profiles, limitsLog };
}

/** The local web UI: its channel, the supervised web process, and what the home and the agent read from them. */
async function addWebChannel(deps: { agent: Agent; cfg: ConfigModule; log: Log; inbound: Inbound; home: Home; quota: Quota }): Promise<void> {
  const { agent, cfg: { config, mcpConfigFingerprints, mcpMissingEnvVars }, log, inbound, home, quota: { profiles, limitsLog } } = deps;
  const { imageStoreBaseDir, fileStoreBaseDir, transcribeVoice, speechEngine, createVoiceSettings, createWebSettings } = inbound;
  const { WebChannel } = await import("../channels/web.js");
  const { WebSupervisor } = await import("../web/supervisor.js");
  const { runningSubsessions } = await import("../web/subsessions-view.js");
  const { ownerSessionKeyReader, sessionKeysReader, subagentModelReader } = await import("../web/data.js");
  const { UsageCache, profileWebUsage } = await import("../web/usage.js");
  const { fetchUsage } = await import("../agent/usage.js");
  // The same reader as `/usage` (Claude Code's OAuth token from the Keychain).
  const usageCache = new UsageCache(() => fetchUsage({ authMethod: config.auth.method,
    onData: (data) => { void limitsLog.recordOAuthUsage(data); } }));
  const { WebRequestJournal } = await import("../web/request-journal.js");
  const { WEB_CHAT_ID } = await import("../web/protocol.js");
  const { OutgoingMediaStore, outgoingImagesDir } = await import("../web/outgoing-media.js");
  // No private-memory guard, no copying (fail closed: pictures are then refused, not filed).
  const guard = await import("../agent/private-memory-guard.js").catch((err: unknown) => {
    log.error({ err }, "The private-memory guard did not load; the web UI refuses the pictures Tomo sends");
    return undefined;
  });
  const { uploadsDir } = await import("../web/uploads.js");
  const web = new WebChannel(config.owner, undefined, {
    uploads: { dir: uploadsDir(config.tomoHome), workspaceDir: imageStoreBaseDir, fileDir: fileStoreBaseDir },
    transcribeVoice,
    outgoingMedia: config.workspaceDir && guard
      ? new OutgoingMediaStore(outgoingImagesDir(config.workspaceDir), { isPrivate: guard.isPrivateAttachmentPath, workspaceDir: config.workspaceDir }) : undefined,
    journal: new WebRequestJournal(join(config.tomoHome, "data", "web", "requests.jsonl")),
    reactionsPath: join(config.tomoHome, "data", "web", "reactions.json"),
    ownerKey: ownerSessionKeyReader({
    owner: config.owner, sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir }),
    taskOutput: (key, taskId) => agent.readTaskOutput(key, taskId),
    toolCommand: (key, toolUseId) => agent.readToolCommand(key, toolUseId),
    taskControl: { stop: (key, taskId) => agent.stopTask(key, taskId), background: (key, toolUseId) => agent.backgroundTask(key, toolUseId) },
    compact: (key, onSettled) => agent.requestOwnerCompact(key, onSettled),
    stop: (key) => agent.stopTurn(key),
    taskModel: subagentModelReader({ owner: config.owner, sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir }),
    usage: profiles ? profileWebUsage(profiles) : (refresh) => usageCache.get(refresh),
    models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) },
    voice: createVoiceSettings({ voice: config.voice, locales: () => speechEngine.supportedLocales() }),
    sessionKeys: sessionKeysReader({ owner: config.owner, sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir }),
    home: { view: () => home.service.web(), snapshot: (input) => home.service.deliverSnapshot(input) },
    subsessions: agent.webSubsessions(),
    // A sandboxed group's request_permission: Allow once / Always allow / Deny.
    permissions: {
      current: () => agent.permissionBroker.views(),
      decide: (id, decision) => agent.permissionBroker.decide(id, decision, "web"),
      revoke: (grantId) => {
        const done = agent.permissionBroker.revokeGrant(grantId, "web");
        return done === null ? "unknown" : done.ok ? "revoked" : "unwritable";
      },
    },
    // The credential broker's password card: only while the broker is on.
    ...(agent.credentialBroker ? { credentials: {
      current: () => agent.credentialBroker?.formRequest("web") ?? null,
      submit: (id, input) => agent.credentialBroker!.fulfill(id, input),
    } } : {}) } satisfies AllDeps<WebChannelOptions, "now" | "credentials">);
  const supervisor = new WebSupervisor(web, {
    ...config.web, owner: config.owner,
    sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir, tomoHome: config.tomoHome,
    workspaceDir: config.workspaceDir, agentName: config.agentName, locale: config.locale, uploadsEnabled: config.saveInboundImages, fileUploadsEnabled: config.saveInboundFiles, cronDbPath: config.dbPath, backupDir: config.backup.dir ?? undefined, todoLimits: config.todos, linkPreviewGroups: config.groupFullAccess, mcpStatus: () => agent.readMcpStatuses(), mcpLoaded: () => ({ fingerprints: { ...mcpConfigFingerprints }, missingEnv: Object.fromEntries(Object.entries(mcpMissingEnvVars).map(([k, v]) => [k, [...v]])) }), mcpOAuth: () => agent.mcpOAuthStates(), restart: () => agent.restartFromWeb(), settings: createWebSettings(), mcpEdit: (edit) => agent.editMcpConfig(edit), groupPolicyPage: agent.groupPolicyPage, mcpLogin: { start: (server) => agent.startMcpLoginFromWeb(server), complete: (redirect) => agent.completeMcpLoginFromWeb(redirect) }, mcpReconnect: (server) => agent.reconnectOwnerMcpServer(server),
    skills: () => agent.readOwnerSkills(),
    subsessionsViewed: () => agent.subsessionsViewed(),
    diagnostic: (message, level = "info") => log[level](message),
  } satisfies AllDeps<WebSupervisorOptions, "externalOrigin" | "tailnetPairing" | "tailnetOwner" | "assetsDir">);
  web.attach(supervisor);
  home.service.attachWeb({ publish: (event) => web.events.publish(event), available: () => supervisor.status().state === "running",
    mayShowTask: (key) => web.mayShowTask(key) });
  agent.addChannel(web);
  agent.onSubsessionsChanged(() => web.publishSubsessionsChanged());
  // The running ones sit at the home's visitor seats (titles only, as the Tasks rail shows them).
  home.feeds.subsessions = () => runningSubsessions(web.subsessionList().tasks);
  agent.onSubsessionsChanged(() => home.service.refresh());
  home.feeds.fill = () => { const usage = config.owner ? agent.contextUsageOf(ownerSessionKey(config.owner)) : undefined; return usage ? usage.used / usage.max : undefined; };
  // /tasks in chat reads the same board the Tasks panel shows.
  agent.setTaskSource(web.tasks);
  web.markRecorded(agent.recordedWebRequests(web.interruptedAwaiting(), WEB_CHAT_ID));
  web.announceInterrupted((items) => agent.noteInterruptedWebRequests(items, WEB_CHAT_ID));
}

/** The cron store (the same database the web process is given), how it is reported, and the home started on it. */
async function openCron(config: TomoConfig, log: Log, home: Home) {
  const { CronStore } = await import("../cron/store.js");
  const { readCronJobsSafely } = await import("./cron-errors.js");
  const store = new CronStore(config.dbPath);
  // An unreadable cron store must not fail the whole watch snapshot or metrics
  // scrape: only the cron section degrades, with a log line. (The scheduler
  // itself refuses to scan until it can read the store.)
  const jobsForReporting = (): CronJob[] => {
    const { jobs, unreadablePath } = readCronJobsSafely(store);
    if (unreadablePath) {
      log.warn({ path: unreadablePath }, "Cron store unreadable; reporting an empty cron section");
    }
    return jobs;
  };
  home.feeds.nextJob = () => {
    let next: number | undefined;
    for (const job of readCronJobsSafely(store).jobs) if (job.enabled && job.nextRunAt !== null && (next === undefined || job.nextRunAt < next)) next = job.nextRunAt;
    return next;
  };
  try { home.service.start(); } catch (err) { log.warn({ err }, "Tomo's home could not start; everything else runs without it"); }
  return { store, jobsForReporting };
}

/** Continuity heartbeats (when on), the weekly version check, and the hourly rollup check. */
async function startBackgroundWork(agent: Agent, config: TomoConfig) {
  const { ContinuityRunner } = await import("../continuity.js");
  const continuity = new ContinuityRunner(agent, config.city, config.continuityScript, {
    intervalMs: config.continuityIntervalMs,
  });
  if (config.continuity) {
    continuity.start();
  }

  // Weekly check, daytime-only notification.
  const { VersionChecker } = await import("../version.js");
  const versionChecker = new VersionChecker(agent);
  versionChecker.start();

  // Hourly check for due daily/weekly/monthly/yearly rollups.
  const { RollupRunner } = await import("../lcm/runner.js");
  const rollupRunner = new RollupRunner(agent);
  rollupRunner.start();
  return { continuity, versionChecker, rollupRunner };
}

/**
 * The nightly memory check (src/memory/verify.ts), in shadow: once a day from
 * 03:00, an isolated read-only session judges the day's memory writes and
 * records what it finds in tomo.db; nothing is sent. Built after the rollup
 * runner (whose closeInterrupted leaves verify rows alone: their heartbeat
 * tells live from stale), and started only once the agent is up, since its
 * recall reads through it.
 */
async function createMemoryVerify(agent: Agent, config: TomoConfig) {
  const { MemoryVerifyScheduler, tidyVerifyRows, memoryVerifyDue, runMemoryVerify } = await import("../memory/verify.js");
  const { configuredVerifyDeps, verifyOwnerKey } = await import("../memory/verify-wiring.js");
  const { sharedTomoDb } = await import("../db/index.js");
  const { configuredUrgentNotifier } = await import("../memory/close.js");
  return new MemoryVerifyScheduler({
    enabled: () => config.memory.verify.enabled,
    due: () => memoryVerifyDue(sharedTomoDb(config.dbPath), Date.now()),
    tidy: () => { tidyVerifyRows(sharedTomoDb(config.dbPath), Date.now()); },
    // Stage 3 (memory.verify.act on): the owner's one note for urgent
    // findings, fixed text and a count, read from state each tick.
    notify: configuredUrgentNotifier(agent),
    run: async (signal) => {
      const ownerKey = verifyOwnerKey();
      // Recall bound to the owner's DM key, read through the daemon's own
      // session store; scope "all" adds the group chats, as on the owner's
      // own turn. No live session is involved.
      const { deps, ledger } = configuredVerifyDeps(ownerKey ? {
        search: (opts) => agent.searchSessionTranscript(ownerKey, opts),
        recall: (opts) => agent.recallSessionTranscript(ownerKey, opts),
        groups: () => agent.groupRecallSources(),
        recallGroup: (key, opts) => agent.recallGroupTranscript(key, opts),
      } : undefined);
      try {
        return await runMemoryVerify({ ...deps, scheduled: true }, signal);
      } finally {
        await ledger.idle();
      }
    },
  });
}

/**
 * Free-space guard for the disk holding ~/.tomo (config `diskGuard`): warns in
 * the log and `tomo status` when it runs low, defers heavy optional work, and
 * tells the owner once when it is critically low. See src/disk-guard.ts.
 */
async function startDiskGuard(agent: Agent, config: TomoConfig) {
  const { DiskGuard, formatGiB, diskGuardStatePath } = await import("../disk-guard.js");
  const { ownerT } = await import("../i18n/index.js");
  const diskGuard = new DiskGuard({
    config: config.diskGuard,
    path: config.diskGuard.path ?? TOMO_HOME,
    statePath: diskGuardStatePath(TOMO_HOME),
    notifyCritical: (state) => agent.notifyOwner(ownerT("notices")("diskCritical", {
      free: formatGiB(state.freeBytes),
      critical: state.criticalFreeGB,
    })),
  });
  diskGuard.start();
  return diskGuard;
}

/**
 * The event socket for the `tomo watch` TUI (the daemon never depends on its
 * clients, src/watch/server.ts), and, when `metrics.enabled`, the Prometheus
 * exporter and the activity log for Loki: two more watch-bus subscribers.
 */
async function startObservers(
  agent: Agent,
  config: TomoConfig,
  cronJobsForReporting: () => CronJob[],
  continuity: { nextFireAt(): number | null },
) {
  const { WatchServer } = await import("../watch/server.js");
  const { buildWatchSnapshot } = await import("../watch/snapshot.js");
  const { getCurrentVersion } = await import("../version.js");
  const daemonStartedAt = Date.now();
  const watchServer = new WatchServer(defaultRuntimePaths.watchSocketPath, {
    getSnapshot: () => buildWatchSnapshot({
      startedAt: daemonStartedAt,
      version: getCurrentVersion(),
      model: config.model,
      overview: () => agent.watchOverview(),
      cronJobs: cronJobsForReporting,
      nextHeartbeatAt: () => continuity.nextFireAt(),
    }),
    sendChat: (text) => agent.handleWatchChat(text),
    compactGate: {
      reserve: (sdkSessionId) => agent.reserveCompactForSdkSession(sdkSessionId),
      finish: (reservation) => agent.finishCompact(reservation),
    },
  });

  const { MetricsExporter } = await import("../metrics/exporter.js");
  const { ActivityLog } = await import("../metrics/activity-log.js");
  let metricsExporter: InstanceType<typeof MetricsExporter> | null = null;
  let activityLog: InstanceType<typeof ActivityLog> | null = null;
  if (config.metrics.enabled) {
    metricsExporter = new MetricsExporter({
      version: getCurrentVersion(),
      model: config.model,
      collectors: {
        cronJobs: cronJobsForReporting,
        nextHeartbeatAt: () => continuity.nextFireAt(),
      },
    });
    await metricsExporter.start(config.metrics.port);
    if (config.metrics.activityLog) {
      activityLog = new ActivityLog({
        path: join(config.logsDir, "activity.ndjson"),
        includeMessageText: config.metrics.includeMessageText,
      });
      activityLog.start();
    }
  }
  return { watchServer, metricsExporter, activityLog };
}

/**
 * Once the channels are up: tell the owner the previous run crashed or was
 * killed (once per streak, see uncleanExitToTell), since nothing else would.
 */
async function tellUncleanExit(agent: Agent, log: Log): Promise<void> {
  const exit: UncleanExit | null = uncleanExitToTell(previousStartupReport);
  if (!exit) return;
  const { ownerT } = await import("../i18n/index.js");
  const t = ownerT("notices");
  const text = exit.state === "crashed" && exit.problem
    ? t("previousRunCrashed", { reason: exit.problem.reason })
    : t("previousRunKilled");
  void agent.notifyOwner(text).catch((err: unknown) => log.warn({ err }, "Could not tell the owner the previous run ended without a clean stop"));
}

/**
 * On SIGINT, SIGTERM or SIGHUP: stop every part (`stopParts`, which hands back what
 * is still settling), then the agent, then exit.
 *
 * The process always exits, with the code a clean stop has: a stop that
 * throws partway must not strand the process with its pid file, port and imsg
 * child (`tomo restart` would wait on a pid that never dies), and a non-zero
 * code would have the LaunchAgent restart a daemon that was told to stop. A
 * part that fails to stop is logged and does not keep the agent from stopping.
 */
function stopOnSignal(log: Log, agent: Agent, stopParts: () => Promise<void>): void {
  // A clean stop exits 0, which the LaunchAgent does not restart. A restart
  // that could only signal itself (scheduleRestart in src/agent/commands.ts)
  // asks for a non-zero exit so launchd brings it back.
  const exitCode = (): number => (process.env[RELAUNCH_ON_EXIT_ENV] === "1" ? RELAUNCH_EXIT_CODE : 0);
  const onSignal = shutdownOnSignal({
    log,
    stopParts,
    stopAgent: () => agent.stop(),
    deadlineMs: SHUTDOWN_DEADLINE_MS,
    exit: (outcome) => {
      if (outcome === "overran") {
        startupReporter?.ended("crashed", { reason: `Shutdown did not finish within ${SHUTDOWN_DEADLINE_MS / 1000}s; Tomo exited without finishing it.` });
      } else {
        startupReporter?.stopped();
      }
      releasePidFile(PID_FILE);
      process.exit(exitCode());
    },
  });
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Only a foreground run in a terminal gets one (the terminal closed): the
  // background daemon has no controlling terminal, and launchd stops with
  // SIGTERM. Node's default would die with no cleanup.
  process.on("SIGHUP", onSignal);
}

/**
 * The signal handler's shutdown: one per process, however many signals come
 * (`tomo restart` under launchd sends two: `kickstart -k`, then its own
 * SIGTERM), and bounded by `deadlineMs` whatever a step does. `exit` is
 * called exactly once.
 */
export function shutdownOnSignal(deps: {
  log: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  stopParts: () => Promise<void>;
  stopAgent: () => Promise<void>;
  deadlineMs: number;
  exit: (outcome: "stopped" | "overran") => void;
}): () => void {
  const { log } = deps;
  let stopping = false;
  let exited = false;
  let deadline: NodeJS.Timeout | undefined;
  const exitOnce = (outcome: "stopped" | "overran"): void => {
    if (exited) return;
    exited = true;
    clearTimeout(deadline);
    deps.exit(outcome);
  };
  const shutdown = async (): Promise<void> => {
    try {
      await deps.stopParts();
    } catch (err) {
      log.error({ err }, "A part of Tomo failed to stop; stopping the agent anyway");
    }
    // `agent.stop()` bounds and swallows its own steps; a throw escaping it
    // is logged, and the exit still happens.
    try {
      await deps.stopAgent();
    } catch (err) {
      log.error({ err }, "Agent shutdown failed; exiting anyway");
    }
    exitOnce("stopped");
  };
  return () => {
    if (stopping) {
      log.warn({}, "Already shutting down; signal ignored");
      return;
    }
    stopping = true;
    deadline = setTimeout(() => {
      log.error({ deadlineMs: deps.deadlineMs }, "Shutdown did not finish in time; exiting without it");
      exitOnce("overran");
    }, deps.deadlineMs);
    deadline.unref();
    shutdown().catch((err: unknown) => {
      log.error({ err }, "Shutdown failed; exiting anyway");
      exitOnce("stopped");
    });
  };
}

async function startDaemon(): Promise<void> {
  const existing = getRunningPid();
  if (existing) {
    // What was asked for is true: not an error. (`tomo init` with autostart
    // already started it; the README's next step is `tomo start`.)
    console.log(`Tomo is already running (PID ${existing}). \`tomo restart\` restarts it.`);
    process.exit(0);
  }

  // With autostart on, start the LaunchAgent's daemon rather than a second,
  // unsupervised one beside it (see startThroughLaunchAgent). Before the
  // checks below: they read this shell's environment, which the LaunchAgent's
  // daemon does not inherit; its own start reports what is wrong.
  const { isAutostartEnabled, isMacOS } = await import("./service.js");
  if (isMacOS() && isAutostartEnabled()) {
    const { startThroughLaunchAgent } = await import("./daemon.js");
    const ok = await startThroughLaunchAgent("Started");
    if (ok) await printWebLinkAndOwnerNotice();
    process.exit(ok ? 0 : 1);
  }

  // Validate config before spawning: the detached child would die at once
  // with the error buried in tomo.err.
  const { assertConfigValid, assertAuthConfigured, assertChannelsConfigured, assertSetUp, ignoredEnvOverridesNotice } = await import("../config.js");
  try {
    assertSetUp();
    assertConfigValid();
    assertAuthConfigured();
    assertChannelsConfigured();
  } catch (err) {
    console.error((err as Error).message);
    // As on the foreground path (see startForeground).
    const envNotice = ignoredEnvOverridesNotice();
    if (envNotice) console.error(envNotice);
    process.exit(1);
  }

  const logFile = join(TOMO_HOME, "logs", "tomo.log");
  const errFile = join(TOMO_HOME, "logs", "tomo.err");

  const { openSync } = await import("node:fs");
  const { mkdirSync: mkdirSyncFs } = await import("node:fs");
  mkdirSyncFs(join(TOMO_HOME, "logs"), { recursive: true });
  const errFd = openSync(errFile, "a");
  const { statSync } = await import("node:fs");
  let errSizeBefore = 0;
  try { errSizeBefore = statSync(errFile).size; } catch { /* fresh file */ }

  const cli = process.argv[1];
  if (cli === undefined) {
    console.error("Cannot determine the tomo CLI path.");
    process.exit(1);
  }
  const child = spawn(process.execPath, [cli, "start", "--foreground"], {
    detached: true,
    stdio: ["ignore", "ignore", errFd],
    env: {
      ...process.env,
      TOMO_LOG_FILE: logFile,
    },
  });

  // Spawning is not success: the child exits 1 if another daemon holds the pid
  // file, with its message buried in tomo.err. Wait until the pid file names
  // this child, or the child is gone.
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on("error", () => resolve(1));
  });
  const outcome = await awaitBackgroundClaim({ pidFile: PID_FILE, childPid: child.pid ?? -1, exited });

  if (outcome.kind === "claimed") {
    // Claiming the pid file is the child's first act; its channels have not
    // even begun to connect. Wait until each has come up or failed, so a
    // missing permission or a bad token is reported here, not found later.
    const { awaitStartupSettled, renderStartOutcome } = await import("./startup-view.js");
    const { isPidAlive } = await import("./pidfile.js");
    const childPid = child.pid ?? -1;
    if (process.stdout.isTTY) console.log("Starting Tomo…");
    const settled = await awaitStartupSettled({
      reportPath: startupReportPath(TOMO_HOME), pid: childPid, exited, isAlive: () => isPidAlive(childPid),
    });
    child.unref();
    const view = renderStartOutcome(settled, childPid);
    for (const line of view.lines) (view.ok ? console.log : console.error)(line);
    if (view.ok) {
      await printWebLinkAndOwnerNotice(childPid);
      console.log(`Logs: ${logFile}`);
      process.exit(0);
    }
    console.error(`Full output: ${errFile}`);
    process.exit(1);
  }
  child.unref();
  const { readFileSync } = await import("node:fs");
  let tail = "";
  try {
    tail = readFileSync(errFile, "utf-8").slice(errSizeBefore).trim();
  } catch { /* nothing to show */ }
  if (outcome.kind === "exited") {
    console.error(`Tomo exited during startup (code ${outcome.code ?? "?"}).${tail ? `\n${tail}` : ""}`);
    console.error(`Full output: ${errFile}`);
  } else {
    console.error(
      `Tomo (PID ${child.pid}) has not claimed the pid file after ${Math.round(outcome.waitedMs / 1000)}s; `
      + `cannot confirm it started. Check \`tomo status\` and ${errFile}.`,
    );
  }
  process.exit(1);
}

/** After a good start: the web link (when the web UI is on) and the no-owner warning. */
async function printWebLinkAndOwnerNotice(daemonPid?: number): Promise<void> {
  const { config, ownerMissingWarning } = await import("../config.js");
  const pid = daemonPid ?? getRunningPid() ?? undefined;
  if (config.web?.enabled && pid !== undefined) {
    const { awaitWebAccessLink, renderWebLink } = await import("./web-link.js");
    for (const line of renderWebLink(await awaitWebAccessLink({ tomoHome: TOMO_HOME, daemonPid: pid }))) console.log(line);
  }
  const ownerWarning = ownerMissingWarning();
  if (ownerWarning) console.log(ownerWarning);
}

export type BackgroundClaimOutcome =
  | { kind: "claimed" }
  | { kind: "exited"; code: number | null }
  | { kind: "timeout"; waitedMs: number };

/**
 * Resolve once `pidFile` names `childPid`, the child has exited, or
 * `timeoutMs` passes, whichever is first.
 */
export async function awaitBackgroundClaim(opts: {
  pidFile: string;
  childPid: number;
  exited: Promise<number | null>;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<BackgroundClaimOutcome> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const pollMs = opts.pollMs ?? 100;
  const started = Date.now();
  let exitCode: number | null | undefined;
  void opts.exited.then((code) => { exitCode = code; });
  for (;;) {
    if (readPidFileRecord(opts.pidFile)?.pid === opts.childPid) return { kind: "claimed" };
    // Let a settled `exited` land before judging; a child that exits 1 the
    // instant after our poll must be reported as exited, not as slow.
    await sleep(0);
    if (exitCode !== undefined) {
      // One last look: the child may have claimed and been killed in the gap.
      if (readPidFileRecord(opts.pidFile)?.pid === opts.childPid) return { kind: "claimed" };
      return { kind: "exited", code: exitCode };
    }
    const waitedMs = Date.now() - started;
    if (waitedMs >= timeoutMs) return { kind: "timeout", waitedMs };
    await sleep(Math.min(pollMs, timeoutMs - waitedMs));
  }
}

/**
 * When this daemon is the one launchd started, say so in the log if the
 * installed LaunchAgent no longer matches what this build would install (a
 * node path pinned to an upgraded-away Homebrew keg, a missing ExitTimeOut).
 * Only a warning: rewriting it means restarting the daemon, which is the
 * owner's call. A daemon started by hand (a dev checkout) is skipped, since
 * its own CLI path would always look like drift.
 */
async function warnOnAutostartDrift(log: { warn: (obj: object, msg: string) => void }): Promise<void> {
  try {
    const service = await import("./service.js");
    if (!service.isMacOS() || !runningUnderLaunchAgent()) return;
    const drift = service.checkAutostartDrift();
    if (!drift) return;
    log.warn(
      { plist: drift.plistPath, differences: drift.differences, fix: drift.reinstallCommand },
      `The installed LaunchAgent is out of date; reinstall it with \`${drift.reinstallCommand}\` (restarts Tomo)`,
    );
  } catch (err) {
    log.warn({ err }, "Could not compare the installed LaunchAgent with the current one");
  }
}
