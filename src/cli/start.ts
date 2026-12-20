import { Command } from "commander";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { acquirePidFile, readPidFileRecord, releasePidFile } from "./pidfile.js";
import { acquireMaintenanceLock, maintenanceLockPath, type MaintenanceLock } from "../db/lock.js";
import { getRunningPid } from "./status-info.js";
import { opencodeSignInMayBeOpen } from "../runtime/opencode/install.js";
import type { AllDeps } from "../all-deps.js";
import type { CronJob } from "../cron/types.js";
import { sleep } from "../sleep.js";
import { ownerSessionKey } from "../owner.js";
import type { HomeSubsession } from "../home/status-reducer.js";
import type { WebChannelOptions } from "../channels/web.js";
import type { WebSupervisorOptions } from "../web/supervisor.js";
import { readStartupReport, setupProblemKey, StartupReporter, startupReportPath, type StartupReport } from "../startup-report.js";
import { explainStartupFailure, RELAUNCH_EXIT_CODE, RELAUNCH_ON_EXIT_ENV, runningUnderLaunchAgent, startupFailureExit, type StartupProblem } from "../startup-errors.js";

/**
 * What a daemon says when it cannot start because the maintenance lock is
 * taken. `signInOpen`: this install has the OpenCode runtime and its lock is held too, which a ChatGPT
 * sign-in (`tomo login openai`) does for as long as it waits; then it is
 * named, since it is no "maintenance command" and may sit there ten minutes.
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
  // under an old plist, neither adds to the streak nor continues one.
  const counted = problem.setup === true && plistRestartsOnlyFailures;
  const prev = previousStartupReport;
  const count = counted && prev?.state === "failed" && prev.setupStreak?.key === key ? prev.setupStreak.count + 1 : 1;
  const result = startupFailureExit(problem, { plistRestartsOnlyFailures, streak: count });
  const written = startupReporter?.ended("failed", problem, {
    waitingForFix: result.waitingForFix,
    ...(counted ? { setupStreak: { key, count } } : {}),
  }) ?? false;
  // Stop retrying only if status and doctor can say why: otherwise keep the
  // old behaviour (launchd retries).
  if (result.waitingForFix && !written) return { code: 1, waitingForFix: false };
  return result;
}

export const startCommand = new Command("start")
  .description("Start Tomo")
  .option("-f, --foreground", "Run in foreground (default: background)")
  .action(async (opts) => {
    // cli.ts runs commander's synchronous `parse()`, so a rejection of this
    // async action is an UNHANDLED rejection. Once the process error handlers
    // are installed that would be "log and continue" — a half-started daemon
    // (pid file held, one channel polling, no schedulers) running forever.
    // Startup failure is fatal; say so and exit through the fatal path.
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

async function startForeground(): Promise<void> {
  // FIRST action, before any await: claim the pid file with O_EXCL. Refuse to
  // start if another tomo (manual daemon or launchd-managed) already owns it —
  // two tomos fight over Telegram polling, the `imsg rpc` child, the metrics
  // port and the session registry.
  //
  // This used to be a plain existsSync/kill(0) check here with the
  // `writeFileSync(PID_FILE, …)` all the way down at the end of startup. The
  // gap between them spanned config load, five mkdirs, a recursive skills
  // copy, channel construction and `await metricsExporter.start()`, so a login
  // autostart racing a manual `tomo start` put BOTH daemons past the check.
  const acquired = acquirePidFile(PID_FILE);
  if (!acquired.ok) {
    console.error(
      acquired.holder === null
        ? `Could not take the pid-file lock (${PID_FILE}.lock stayed busy). Another tomo process may be starting or stopping; refusing to start a second instance. Check \`tomo status\` and retry.`
        : `Tomo is already running (PID ${acquired.holder}). Refusing to start a second instance.`,
    );
    process.exit(1);
  }
  if (acquired.tookOverStale !== null) {
    console.error(`Removed a stale PID file left by PID ${acquired.tookOverStale} (no longer running); taking over.`);
  }
  // Release on every exit path, not just the signal handlers: the config
  // validation below can `process.exit(1)`, and leaving our own dead pid on
  // disk would make the next `tomo start` print a stale-takeover line for a
  // daemon that never started.
  process.on("exit", () => releasePidFile(PID_FILE));
  // What `tomo start` / `tomo status` read to say how this start went. The
  // previous report first: how many starts in a row failed the same way.
  previousStartupReport = readStartupReport(startupReportPath(TOMO_HOME));
  startupReporter = new StartupReporter(startupReportPath(TOMO_HOME));
  startupReporter.write();

  // SECOND, still before any await: the lock the maintenance commands
  // (`tomo db repair` / `db export`, `tomo backup restore`) take. A daemon
  // launchd respawns while one of them runs must not start under it. Held
  // until this process exits; the kernel releases it however that happens.
  // Kept in a module variable: a lock object nothing references could be
  // collected, and closing its connection would let go of the lock.
  // (`??=`: a second start in one process, as the start tests do, already holds it.)
  daemonMaintenanceLock ??= acquireMaintenanceLock(maintenanceLockPath(TOMO_HOME), { waitMs: MAINTENANCE_LOCK_WAIT_MS });
  if (!daemonMaintenanceLock) {
    const refusal = maintenanceLockRefusal(maintenanceLockPath(TOMO_HOME), opencodeSignInMayBeOpen(TOMO_HOME));
    console.error(refusal.line);
    startupReporter?.ended("failed", { reason: refusal.reason, fix: "Wait for it to finish, then start Tomo again." });
    process.exit(1);
  }

  // Before the config and agent imports, but AFTER the synchronous pid-file
  // claim above (an await in front of the exclusion gate would re-open the
  // double-start window): a module-level throw or a rejected top-level import
  // in the block below happens before pino exists, and Node's default output
  // carries no marker. Upgraded to the real logger (and given the
  // inbound-salvage hook) a few lines down; installing twice is idempotent by
  // replacement.
  const { installBootstrapErrorHandlers, installProcessErrorHandlers } = await import("../process-handlers.js");
  installBootstrapErrorHandlers();

  // Validate config before loading the heavy daemon modules so a fresh
  // install fails with a clear message instead of a module-load crash.
  const {
    config, assertConfigValid, assertAuthConfigured, assertChannelsConfigured, assertSetUp, configFileUnreadable,
    ignoredEnvOverrideNames, ignoredEnvOverridesNotice, retiredConfigKeys, retiredConfigNotice,
    mcpMissingEnvNotice, mcpMissingEnvVars, mcpConfigFingerprints,
  } = await import("../config.js");
  // An env override that is set but blank is ignored in favour of the config
  // file (config.ts envVar). Say so once, whichever way startup goes: nothing
  // else prints the effective model/token, so a mistyped
  // `CLAUDE_MODEL=$UNSET` is otherwise indistinguishable from a working
  // override — and on the failure path, "set TELEGRAM_BOT_TOKEN" makes no
  // sense to someone whose shell already has `TELEGRAM_BOT_TOKEN=` in it.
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

  const { Agent } = await import("../agent.js");
  const { log, configureLogRotation } = await import("../logger.js");
  // Size rotation of tomo.log (config `logs`). Only the daemon rotates; a log
  // already over the limit is rotated right here.
  configureLogRotation({ maxBytes: config.logs.maxSizeMB * 1024 * 1024, keep: config.logs.keep });
  if (envNotice) log.info({ vars: [...ignoredEnvOverrideNames] }, envNotice);
  const retiredNotice = retiredConfigNotice();
  if (retiredNotice) log.warn({ keys: [...retiredConfigKeys] }, retiredNotice);
  const mcpEnvNotice = mcpMissingEnvNotice();
  if (mcpEnvNotice) log.warn({ mcpMissingEnv: mcpMissingEnvVars }, mcpEnvNotice);
  startupReporter?.mcpMissingEnv(mcpMissingEnvVars);
  await warnOnAutostartDrift(log);

  // Upgrade the bootstrap handlers to pino, and give the exception path its
  // one salvage step. The hook is read through a mutable holder because the
  // handlers are installed before `agent` exists — a crash between here and
  // the assignment below simply has nothing to salvage yet.
  // See src/process-handlers.ts for why a rejection is survived and an
  // uncaught exception is not.
  let salvageInbound: (() => void) | null = null;
  installProcessErrorHandlers({ logger: log, beforeExit: (err) => {
    startupReporter?.ended(startupReporter.current().state === "starting" ? "failed" : "crashed", explainStartupFailure(err));
    salvageInbound?.();
  } });
  const { TelegramChannel } = await import("../channels/index.js");
  const { clearPartialFiles } = await import("../channels/inbound-storage.js");
  const { CronScheduler } = await import("../cron/scheduler.js");
  const { PetScheduler } = await import("../mcp/pet-scheduler.js");

  // Ensure directories exist (handles upgrades where new dirs were added)
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(config.workspaceDir, "tmp"), { recursive: true });
  mkdirSync(join(config.workspaceDir, "memory"), { recursive: true });
  mkdirSync(join(config.workspaceDir, "memory", "journal"), { recursive: true });
  mkdirSync(join(TOMO_HOME, "data", "cron"), { recursive: true });
  mkdirSync(join(TOMO_HOME, "logs"), { recursive: true });

  // Sync defaults on startup (handles upgrades)
  const { copyFileSync, existsSync: fileExists } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { dirname: dirnameFn } = await import("node:path");
  const { fileURLToPath: fileUrlFn } = await import("node:url");
  const __dirname = dirnameFn(fileUrlFn(import.meta.url));
  const defaultsDir = resolve(__dirname, "../../defaults");

  // Copy missing workspace files (CONTINUITY.md, etc.)
  for (const file of ["CONTINUITY.md"]) {
    const dest = join(config.workspaceDir, file);
    const src = join(defaultsDir, file);
    if (!fileExists(dest) && fileExists(src)) {
      copyFileSync(src, dest);
    }
  }

  // Sync tomo- skills (always overwrite to pick up updates; Markdown rendered
  // so the home skill's lists come from the scene format).
  const { syncBundledSkills } = await import("../workspace/bundled-skills.js");
  try { syncBundledSkills(join(defaultsDir, "skills"), join(config.workspaceDir, ".claude", "skills")); }
  catch (err) { log.warn({ err }, "Bundled skills could not be synced"); }

  // Drop restart requests that can no longer be honoured before any session
  // can observe one. A request outlives the daemon whenever the process went
  // away before its turn ended (which is the case a `tomo restart` request is
  // most likely to produce), and without this the directory only ever grows.
  const { sweepStaleRestartRequests } = await import("../restart-request.js");
  // Each one is a restart the owner was told would happen and now will not, so
  // report them individually at warn rather than as a count.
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

  // Before anything can read or schedule cron jobs (the agent's owner
  // adoption and task links, the web process, the scheduler): bring an old
  // data/cron/jobs.json into the database. Only the daemon does this; other
  // processes refuse while such a file is waiting. A failure is logged and
  // leaves every cron surface refusing (CronStoreReadError), never empty.
  {
    const { importLegacyCronJobs } = await import("../cron/store.js");
    // A busy database (a CLI holding a write past the busy timeout) is
    // transient: retry for about half a minute before the scheduler starts,
    // since giving up here leaves every job off until the next restart.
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

  const agent = new Agent();
  agent.setChannelHealthListener((name, health) => startupReporter?.channel(name, health));
  // Owner notices, legacy adoption and the pre-created owner session entry —
  // before any channel can deliver a message.
  agent.prepareOwner();
  // The messages this daemon accepted and would now never answer are recorded
  // in the transcript even on the crash path (#294).
  salvageInbound = () => agent.recordUnprocessedInboundOnCrash();

  const imageStoreBaseDir = config.saveInboundImages ? config.workspaceDir : undefined;
  // Separate gate from images: the any-MIME store is path-only — the bytes are
  // not attached to the message and are not sent to the API automatically, so
  // keeping it on costs disk while leaving the assistant free to open the path
  // deliberately. Defaults to the image setting in config.ts.
  // `undefined` is load-bearing: it is what turns the store OFF in the channel,
  // which no longer re-derives the value from `imageStoreBaseDir`.
  const fileStoreBaseDir = config.saveInboundFiles ? config.workspaceDir : undefined;
  await clearPartialFiles(config.workspaceDir);

  // Voice messages are transcribed on this Mac (src/voice/), in the language
  // `voice.language` names at the time. The helper is built in the
  // background now so the first voice message does not wait for it; without
  // the developer tools nothing is built and no dialog opens (speech.ts).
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
      // Path kept verbatim from the pre-2026-08-27 BlueBubbles channel: chat.db
      // message GUIDs were identical across both backends, so the store carried
      // over the cutover and messages already dispatched were not re-dispatched.
      // Do not rename it — old installs still have GUIDs in this file.
      dedupeStorePath: join(config.tomoHome, "data", "imessage", "seen-message-guids.json"),
      cursorStorePath: join(config.tomoHome, "data", "imessage", "imsg-watch-cursor.json"),
      // Read at each use: `tomo config` may change the owner's handles.
      ownerHandles: () => config.owner?.imessage ?? [],
      checksStatePath: imessageChecksPath(config.tomoHome),
    }));
  }

  // Tomo's home (src/home/): the scene store, the status the web UI draws,
  // and the picture broker home_check uses. The next job is read from the
  // cron store once it exists (below).
  const { HomeService, setHomeService } = await import("../home/service.js");
  const { PetStore } = await import("../mcp/pet-store.js");
  let homeNextJob: () => number | undefined = () => undefined;
  let homeSubsessions: () => readonly HomeSubsession[] = () => [];
  let homeFill: () => number | undefined = () => undefined;
  const home = new HomeService({
    workspaceDir: config.workspaceDir,
    lastGoodPath: join(config.tomoHome, "data", "home", "last-good.json"),
    // The window's sky: only the city goes to wttr.in, as for the heartbeat.
    city: config.city,
    nextJobAt: () => homeNextJob(),
    subsessions: () => homeSubsessions(),
    fill: () => homeFill(),
    petMood: () => { const pets = new PetStore(); const pet = pets.load(); return pet ? pets.computeMood(pet) : undefined; },
  });
  setHomeService(home);

  // Quota history (usage/limits-log.ts): every SDK rate_limit_event, whatever
  // channel the turn came from. Recording only; it never throws.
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

  // Optional UI failures must not become a messaging startup prerequisite.
  if (config.web?.enabled) {
    try {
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
      const guard = await import("../agent/private-memory-guard.js").catch(() => undefined);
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
        home: { view: () => home.web(), snapshot: (input) => home.deliverSnapshot(input) },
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
      home.attachWeb({ publish: (event) => web.events.publish(event), available: () => supervisor.status().state === "running",
        mayShowTask: (key) => web.mayShowTask(key) });
      agent.addChannel(web);
      agent.onSubsessionsChanged(() => web.publishSubsessionsChanged());
      // The running ones sit at the home's visitor seats (titles only, as the Tasks rail shows them).
      homeSubsessions = () => runningSubsessions(web.subsessionList().tasks);
      agent.onSubsessionsChanged(() => home.refresh());
      homeFill = () => { const usage = config.owner ? agent.contextUsageOf(ownerSessionKey(config.owner)) : undefined; return usage ? usage.used / usage.max : undefined; };
      // /tasks in chat reads the same board the Tasks panel shows.
      agent.setTaskSource(web.tasks);
      web.markRecorded(agent.recordedWebRequests(web.interruptedAwaiting(), WEB_CHAT_ID));
      web.announceInterrupted((items) => agent.noteInterruptedWebRequests(items, WEB_CHAT_ID));
    } catch (err) { log.warn({ err }, "Web UI unavailable; messaging channels remain active."); }
  }

  const { CronStore } = await import("../cron/store.js");
  const { readCronJobsSafely } = await import("./cron-errors.js");
  // The same database the web process is given above.
  const cronStore = new CronStore(config.dbPath);
  // The watch snapshot and the metrics scrape must not fail whole because
  // the cron store is unreadable: dropping a `tomo watch` client or 500ing a
  // scrape hides every other thing those surfaces report. Degrade the cron
  // section only, and say so in the log (the scheduler surfaces the same
  // failure properly, by refusing to scan until it can read the store).
  const cronJobsForReporting = (): CronJob[] => {
    const { jobs, unreadablePath } = readCronJobsSafely(cronStore);
    if (unreadablePath) {
      log.warn({ path: unreadablePath }, "Cron store unreadable; reporting an empty cron section");
    }
    return jobs;
  };
  homeNextJob = () => {
    let next: number | undefined;
    for (const job of readCronJobsSafely(cronStore).jobs) if (job.enabled && job.nextRunAt !== null && (next === undefined || job.nextRunAt < next)) next = job.nextRunAt;
    return next;
  };
  try { home.start(); } catch (err) { log.warn({ err }, "Tomo's home could not start; everything else runs without it"); }
  const scheduler = new CronScheduler(agent, cronStore);
  const petScheduler = new PetScheduler(agent);

  // Start continuity runner if enabled
  const { ContinuityRunner } = await import("../continuity.js");
  const continuity = new ContinuityRunner(agent, config.city, config.continuityScript, {
    intervalMs: config.continuityIntervalMs,
  });
  if (config.continuity) {
    continuity.start();
  }

  // Start version checker (weekly check, daytime-only notification)
  const { VersionChecker } = await import("../version.js");
  const versionChecker = new VersionChecker(agent);
  versionChecker.start();

  // Start LCM rollup runner (hourly check for due daily/weekly/monthly/yearly promotions)
  const { RollupRunner } = await import("../lcm/runner.js");
  const rollupRunner = new RollupRunner(agent);
  rollupRunner.start();

  // The nightly memory check (src/memory/verify.ts), in shadow: once a day
  // from 03:00, an isolated read-only session judges the day's memory writes
  // and records what it finds in tomo.db; nothing is sent. Started after the
  // rollup runner (whose closeInterrupted leaves verify rows alone: they are
  // told live or stale by their heartbeat, here and in the claim), and
  // started (below) only once the agent is up: its recall reads through it.
  const { MemoryVerifyScheduler, tidyVerifyRows, memoryVerifyDue, runMemoryVerify } = await import("../memory/verify.js");
  const { configuredVerifyDeps, verifyOwnerKey } = await import("../memory/verify-wiring.js");
  const { sharedTomoDb } = await import("../db/index.js");
  const { configuredUrgentNotifier } = await import("../memory/close.js");
  const memoryVerify = new MemoryVerifyScheduler({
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

  // Free-space guard for the disk holding ~/.tomo (config `diskGuard`): warns
  // in the log and `tomo status` when it runs low, defers heavy optional work,
  // and tells the owner once when it is critically low. See src/disk-guard.ts.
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

  // Watch server: event socket for the `tomo watch` TUI. The daemon never
  // depends on clients — see src/watch/server.ts.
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

  // Metrics exporter + activity log: two more watch-bus subscribers, for
  // Prometheus scrapes and Loki tailing. Off unless config.metrics.enabled.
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

  // NB: the pid file was already written at the top of this function. Writing
  // it here (as this used to) is what allowed two daemons to start at once.

  const shutdown = async () => {
    profiles?.stop();
    activityLog?.stop();
    metricsExporter?.stop();
    watchServer.stop();
    home.stop();
    versionChecker.stop();
    rollupRunner.stop();
    // Bounded: an aborted check saves its verdicts and records itself interrupted first.
    const verifySettled = memoryVerify.stop();
    diskGuard.stop();
    continuity.stop();
    petScheduler.stop();
    voiceSynth.stopSweeping();
    scheduler.stop();
    // `agent.stop()` bounds and swallows its own steps, but a throw escaping it
    // must still not strand the process: the daemon would sit there with a
    // stale PID file, holding the port and the imsg child, and `tomo restart`
    // would find a pid that never dies. Exit is the one thing that always
    // happens.
    await verifySettled;
    try {
      await agent.stop();
    } catch (err) {
      log.error({ err }, "Agent shutdown failed; exiting anyway");
    }
    startupReporter?.stopped();
    releasePidFile(PID_FILE);
    // A clean stop exits 0, which the LaunchAgent does not restart. A restart
    // that could only signal itself (commands.ts scheduleRestart) asks for a
    // non-zero exit so launchd brings it back.
    process.exit(process.env[RELAUNCH_ON_EXIT_ENV] === "1" ? RELAUNCH_EXIT_CODE : 0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await agent.start();
  scheduler.start();
  memoryVerify.start();
  petScheduler.start();
  watchServer.start();
  startupReporter?.running();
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

  // Validate config before spawning: the detached child would die instantly
  // with this error buried in tomo.err while we print "started in background".
  const { assertConfigValid, assertAuthConfigured, assertChannelsConfigured, assertSetUp, ignoredEnvOverridesNotice } = await import("../config.js");
  try {
    assertSetUp();
    assertConfigValid();
    assertAuthConfigured();
    assertChannelsConfigured();
  } catch (err) {
    console.error((err as Error).message);
    // Same explanation the foreground path gives: a blank override is the
    // likeliest reason "set X" reads as nonsense to someone who has `X=` set.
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

  // Re-run ourselves in foreground mode as a detached child
  const child = spawn(process.execPath, [process.argv[1], "start", "--foreground"], {
    detached: true,
    stdio: ["ignore", "ignore", errFd],
    env: {
      ...process.env,
      TOMO_LOG_FILE: logFile,
    },
  });

  // Do not report success on the strength of having spawned. The child's
  // first act is `acquirePidFile`, and it exits 1 if another daemon holds the
  // file — so two concurrent `tomo start`s used to both print "started" while
  // one child died with its message buried in tomo.err. Wait until the pid
  // file names this child, or the child is gone.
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
 * `timeoutMs` passes — whichever is first. Exported for tests.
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
