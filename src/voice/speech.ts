import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../logger.js";
import { inheritedEnv } from "../child-env.js";

/**
 * ON-DEVICE SPEECH RECOGNITION (Apple SpeechAnalyzer + SpeechTranscriber).
 *
 * The recognizer is a small Swift program, `native/tomo-speech.swift`, shipped
 * as SOURCE in the npm package and compiled on first use with the Xcode
 * command line tools' `swiftc` (well under a few seconds). The binary is cached under
 * `<tomoHome>/cache/speech/tomo-speech-<hash of the source>`, so an upgrade
 * that changes the source builds a new one and an unchanged one is reused.
 *
 * Why compile on the owner's Mac rather than ship a binary: no signing or
 * notarization story for a prebuilt executable inside an npm tarball, no
 * architecture matrix, and the Speech framework is the OS's own anyway.
 *
 * NEVER THE "INSTALL DEVELOPER TOOLS" DIALOG. `/usr/bin/swiftc` is an `xcrun`
 * shim: on a Mac without the command line tools (or Xcode) running it opens
 * macOS's dialog offering to install them. The daemon builds the helper at
 * start, and a voice message or the web Config tab can ask for it again, so
 * before the shim is run `developerToolsInstalled` asks `xcode-select -p`
 * (which opens nothing) and looks for `swiftc` where it points. No tools: no
 * build, the engine is unavailable, as below.
 *
 * Degrades quietly: on a platform other than macOS, without `swiftc`, on a
 * macOS older than 26 (the helper reports `unsupported-os`), or whenever a
 * transcription fails or times out, the caller gets `{ ok: false }` and keeps
 * its old behaviour (the audio file's path only). Nothing here throws.
 */

/** What a transcription came to. `reason` is one of the helper's error codes, or a local one. */
export type TranscriptionOutcome =
  | { ok: true; text: string; locale: string }
  | { ok: false; reason: string; detail?: string };

/** The recognizer, as the rest of Tomo sees it (tests inject a fake). */
export interface SpeechEngine {
  /** `signal`: give up (the helper is killed); the outcome is then `aborted`. */
  transcribe(audioPath: string, locale: string, signal?: AbortSignal): Promise<TranscriptionOutcome>;
  /** BCP-47 locales SpeechTranscriber supports here; null when it cannot be asked. */
  supportedLocales(): Promise<string[] | null>;
}

export interface ExecResult {
  code: number | null; stdout: string; stderr: string; timedOut: boolean;
  /** The program could not be started at all (ENOENT, EACCES, EBADARCH…). */
  spawnError?: string;
}
export type ExecFn = (file: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal) => Promise<ExecResult>;

/** Run a program with a hard deadline (SIGKILL), never throwing. */
export const execWithTimeout: ExecFn = (file, args, timeoutMs, signal) => new Promise((resolve) => {
  execFile(file, [...args], { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, encoding: "utf8", env: inheritedEnv(), ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
    if (!err) { resolve({ code: 0, stdout, stderr, timedOut: false }); return; }
    const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string };
    resolve({
      code: typeof e.code === "number" ? e.code : null,
      stdout: stdout ?? "",
      stderr: stderr || e.message,
      timedOut: Boolean(e.killed) && e.signal === "SIGKILL",
      // An errno (ENOENT, EACCES, EBADARCH): the spawn itself failed. Not ABORT_ERR or ERR_* (maxBuffer).
      ...(typeof e.code === "string" && /^E[A-Z0-9]+$/.test(e.code) ? { spawnError: e.code } : {}),
    });
  });
});

/** The helper's source, next to the package root (`dist/voice/` and `src/voice/` both sit two levels down). */
export const SPEECH_HELPER_SOURCE = fileURLToPath(new URL("../../native/tomo-speech.swift", import.meta.url));

/** One transcription, model download on first use of a locale included. */
export const TRANSCRIBE_TIMEOUT_MS = 45_000;
/** Building the helper (a cold module cache can take a while). */
const COMPILE_TIMEOUT_MS = 180_000;
/** After a failed build, how long before trying again (not on every voice message). */
const COMPILE_RETRY_MS = 10 * 60_000;
/** An ffmpeg transcode of an audio file the helper could not read. */
const FFMPEG_TIMEOUT_MS = 30_000;

export interface AppleSpeechEngineOptions {
  tomoHome: string;
  platform?: NodeJS.Platform;
  source?: string;
  exec?: ExecFn;
  /** The compiler. Default: `/usr/bin/swiftc`, the `xcrun` shim (see NEVER THE DIALOG). */
  swiftc?: string;
  /**
   * Are the developer tools there, so that `swiftc` compiles instead of
   * opening the install dialog? Asked before every build. Default: with the
   * default `swiftc`, `developerToolsInstalled()`; with another, yes.
   */
  developerTools?: () => Promise<boolean>;
  /** ffmpeg to retry an unreadable file with; null: none. Default: found on PATH / Homebrew. */
  ffmpeg?: string | null;
  transcribeTimeoutMs?: number;
  now?: () => number;
}

/** First ffmpeg found in the usual places, or null. */
export function findFfmpeg(): string | null {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir && existsSync(join(dir, "ffmpeg"))) return join(dir, "ffmpeg");
  }
  return null;
}

/** The `xcrun` shim, which opens the install dialog when there are no developer tools. */
const SWIFTC_SHIM = "/usr/bin/swiftc";

/**
 * Are Xcode or its command line tools installed? `xcode-select -p` names the
 * active developer directory (or `DEVELOPER_DIR`) and fails when there is
 * none; unlike the `swiftc` shim it opens no dialog. The directory it names
 * may have been deleted since, so `swiftc` must be in it: the command line
 * tools' `usr/bin`, or Xcode's default toolchain.
 */
export async function developerToolsInstalled(run: ExecFn = execWithTimeout): Promise<boolean> {
  // `execWithTimeout` gives the child its environment from child-env.ts.
  const result = await run("/usr/bin/xcode-select", ["-p"], 10_000);
  const dir = result.code === 0 ? result.stdout.trim() : "";
  if (!dir) return false;
  return [join(dir, "usr", "bin", "swiftc"), join(dir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swiftc")].some((path) => existsSync(path));
}

const ABORTED = Symbol("aborted");
/** `promise`, or ABORTED as soon as `signal` aborts (the promise itself goes on). */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err: unknown) => { signal.removeEventListener("abort", onAbort); reject(err); });
  });
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn errors that say the system was short of a resource at that moment
 * (processes, file descriptors, memory), not that the helper is bad: this one
 * call fails, and the helper is neither deleted nor rebuilt (a rebuild under
 * the same pressure would most likely fail too, and turn transcription off
 * for COMPILE_RETRY_MS).
 */
const TRANSIENT_SPAWN_ERRORS: ReadonlySet<string> = new Set(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]);

/** The helper itself would not start (missing, not executable, refused by the system): worth one rebuild. */
function launchFailed(result: ExecResult): boolean {
  return result.spawnError !== undefined && !TRANSIENT_SPAWN_ERRORS.has(result.spawnError);
}

function parseJsonLine(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split("\n").filter(Boolean).at(-1);
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class AppleSpeechEngine implements SpeechEngine {
  private readonly platform: NodeJS.Platform;
  private readonly source: string;
  private readonly exec: ExecFn;
  private readonly swiftc: string;
  private readonly developerTools: () => Promise<boolean>;
  private readonly ffmpeg: string | null;
  private readonly transcribeTimeoutMs: number;
  private readonly now: () => number;
  private building: Promise<string | null> | null = null;
  private failedAt: number | null = null;
  private locales: Promise<string[] | null> | null = null;
  /** The helper this run built or found, once it is known. */
  private built: string | null = null;
  /**
   * Bumped whenever the helper is dropped for a fresh build. A run that could
   * not launch the helper it got from an older generation does not drop it
   * again: another run already did, and what is there now is the new build.
   */
  private generation = 0;

  constructor(private readonly options: AppleSpeechEngineOptions) {
    this.platform = options.platform ?? process.platform;
    this.source = options.source ?? SPEECH_HELPER_SOURCE;
    this.exec = options.exec ?? execWithTimeout;
    this.swiftc = options.swiftc ?? SWIFTC_SHIM;
    this.developerTools = options.developerTools ?? (this.swiftc === SWIFTC_SHIM ? () => developerToolsInstalled() : () => Promise.resolve(true));
    this.ffmpeg = options.ffmpeg === undefined ? findFfmpeg() : options.ffmpeg;
    this.transcribeTimeoutMs = options.transcribeTimeoutMs ?? TRANSCRIBE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** Path of the built helper, building it if needed; null when it cannot be had. */
  binary(): Promise<string | null> {
    if (this.platform !== "darwin") return Promise.resolve(null);
    if (this.failedAt !== null && this.now() - this.failedAt < COMPILE_RETRY_MS) return Promise.resolve(null);
    // A helper built earlier in this run that has since gone (the cache was
    // cleared) or lost its execute bit is built again, not run from memory.
    if (this.built && !isExecutableFile(this.built)) { this.built = null; this.building = null; this.generation++; }
    this.building ??= this.settle(this.build());
    return this.building;
  }

  private settle(building: Promise<string | null>): Promise<string | null> {
    return building.then((path) => {
      if (!path) { this.failedAt = this.now(); this.building = null; }
      this.built = path;
      return path;
    });
  }

  /**
   * The helper from generation `gen` would not start: drop it and build again,
   * once per generation. Concurrent runs that hit the same failure share that
   * one rebuild instead of each deleting the binary the other just built.
   */
  private rebuild(bin: string, gen: number): Promise<string | null> {
    if (gen === this.generation) {
      this.generation++;
      this.built = null;
      this.building = this.settle(rm(bin, { force: true }).catch(() => undefined).then(() => this.build()));
    }
    return this.binary();
  }

  /**
   * Run the helper; when it cannot even start (removed, not executable, a
   * stale binary the system refuses), drop it, build it once more and run
   * that. A helper that ran and failed is not retried.
   */
  private async runHelper(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<ExecResult & { bin: string } | null> {
    const pending = this.binary();
    const gen = this.generation;
    const bin = await abortable(pending, signal);
    if (bin === ABORTED || !bin) return null;
    const result = await this.exec(bin, args, timeoutMs, signal);
    if (!launchFailed(result) || signal?.aborted) return { ...result, bin };
    log.warn({ bin, stderr: result.stderr.slice(0, 500) }, "Speech helper would not start; building it again");
    const again = await abortable(this.rebuild(bin, gen), signal);
    if (again === ABORTED || !again) return null;
    return { ...(await this.exec(again, args, timeoutMs, signal)), bin: again };
  }

  private async build(): Promise<string | null> {
    let sourceText: Buffer;
    try {
      sourceText = readFileSync(this.source);
    } catch (err) {
      log.warn({ err, source: this.source }, "Speech helper source missing; voice messages will not be transcribed");
      return null;
    }
    const hash = createHash("sha256").update(sourceText).digest("hex").slice(0, 16);
    const dir = join(this.options.tomoHome, "cache", "speech");
    const target = join(dir, `tomo-speech-${hash}`);
    if (isExecutableFile(target)) return target;
    // Not the shim without the tools: it would open macOS's install dialog (NEVER THE DIALOG).
    if (!(await this.developerTools().catch(() => false))) {
      log.info("The Xcode command line tools are not installed, so the speech helper is not built; voice messages will not be transcribed (install them with `xcode-select --install`)");
      return null;
    }
    // Something unusable under the helper's name (half a copy, no execute bit): replaced.
    if (existsSync(target)) await rm(target, { force: true }).catch(() => undefined);
    try {
      await mkdir(dir, { recursive: true });
    } catch (err) {
      log.warn({ err, dir }, "Could not create the speech helper cache directory");
      return null;
    }
    // Built beside its final name and renamed in: a CLI and the daemon building at once
    // each rename a complete binary, and nobody runs a half-written one.
    const partial = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.partial`;
    const started = this.now();
    const result = await this.exec(this.swiftc, ["-O", "-parse-as-library", "-o", partial, this.source], COMPILE_TIMEOUT_MS);
    if (result.code !== 0 || !existsSync(partial)) {
      await rm(partial, { force: true }).catch(() => undefined);
      log.warn({ code: result.code, timedOut: result.timedOut, stderr: result.stderr.slice(0, 2000) },
        "Could not build the speech helper (needs the Xcode command line tools' swiftc); voice messages will not be transcribed");
      return null;
    }
    try {
      await rename(partial, target);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => undefined);
      if (!isExecutableFile(target)) {
        log.warn({ err, target }, "Could not install the speech helper");
        return null;
      }
    }
    log.info({ path: target, ms: this.now() - started }, "Built the speech helper");
    return target;
  }

  supportedLocales(): Promise<string[] | null> {
    this.locales ??= (async () => {
      const result = await this.runHelper(["locales"], 30_000);
      if (!result) return null;
      const parsed = parseJsonLine(result.stdout);
      const list = parsed?.locales;
      if (result.code !== 0 || !Array.isArray(list)) {
        log.warn({ code: result.code, stdout: result.stdout.slice(0, 500) }, "Could not list speech recognition locales");
        return null;
      }
      return list.filter((l): l is string => typeof l === "string");
    })().then((list) => {
      if (!list) this.locales = null; // asked again next time
      return list;
    });
    return this.locales;
  }

  async transcribe(audioPath: string, locale: string, signal?: AbortSignal): Promise<TranscriptionOutcome> {
    // A build in progress is shared and carries on; only this call stops waiting for it.
    if (this.platform !== "darwin") return { ok: false, reason: "unsupported-platform" };
    const first = await this.run(audioPath, locale, signal);
    if (first.ok || first.reason !== "unreadable-audio" || !this.ffmpeg || signal?.aborted) return first;
    // A format Core Audio cannot open (it reads CAF, M4A, MP3, WAV and Ogg/Opus
    // itself): one more try through ffmpeg, as 16 kHz mono WAV.
    const wav = join(tmpdir(), `tomo-speech-${randomUUID()}.wav`);
    try {
      const converted = await this.exec(this.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-i", audioPath, "-ac", "1", "-ar", "16000", wav], FFMPEG_TIMEOUT_MS, signal);
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      if (converted.code !== 0) return first;
      return await this.run(wav, locale, signal);
    } finally {
      await rm(wav, { force: true }).catch(() => undefined);
    }
  }

  private async run(audioPath: string, locale: string, signal?: AbortSignal): Promise<TranscriptionOutcome> {
    // A build in progress is shared and carries on; only this call stops waiting for it.
    const result = await this.runHelper(["transcribe", audioPath, locale], this.transcribeTimeoutMs, signal);
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (!result) return { ok: false, reason: "helper-unavailable" };
    if (result.timedOut) return { ok: false, reason: "timeout" };
    const parsed = parseJsonLine(result.stdout);
    if (result.code === 0 && parsed && typeof parsed.text === "string") {
      return { ok: true, text: parsed.text, locale: typeof parsed.locale === "string" ? parsed.locale : locale };
    }
    const reason = typeof parsed?.error === "string" ? parsed.error : "helper-failed";
    const detail = typeof parsed?.message === "string" ? parsed.message : result.stderr.slice(0, 500);
    return { ok: false, reason, detail };
  }
}
