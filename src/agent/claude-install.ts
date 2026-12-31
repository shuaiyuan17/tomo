/**
 * The Claude Code program, for an install without the SDK's own package of it
 * (`@anthropic-ai/claude-agent-sdk-darwin-arm64`): that package, the version
 * and sha512 this build was made with, is downloaded from npm into
 * `<tomoHome>/data/claude/<version>/claude`. The program is kept exactly as
 * published. It is checked in a staging folder and renamed into place last, so
 * a file at that path is always a whole, checked one. When it is needed at all
 * is claude-login.ts's to say (`downloadedClaude`).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inheritedEnv } from "../child-env.js";
import { acquireMaintenanceLock, type MaintenanceLock } from "../db/lock.js";
import { errorMessage, shortErrorMessage } from "../error-text.js";
import { fsyncDirQuietly, fsyncFileSync, isEnoent } from "../fs-utils.js";
import { liveRestorePid } from "../restore-lock.js";
import { defaultRuntimePaths } from "../runtime-paths.js";

const PACKAGE = "@anthropic-ai/claude-agent-sdk-darwin-arm64";
const execFileP = promisify(execFile);
const STAGING = "staging";
const LOCK_POLL_MS = 1000;
/** Signed by Anthropic with its Developer ID, as Claude Code: the program's own designated requirement. Exported for tests. */
export const SIGNED_BY_ANTHROPIC = 'identifier "com.anthropic.claude-code" and anchor apple generic'
  + " and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
  + ' and certificate leaf[subject.OU] = "Q6L2SF6YDW"';

export interface ClaudePin {
  version: string;
  url: string;
  /** npm's own form: `sha512-<base64>`. */
  integrity: string;
}

/** The package as `package-lock.json` pins it. Throws when the lock does not name it in full. */
export function claudePinFromLock(lock: unknown): ClaudePin {
  const entry = (lock as { packages?: Record<string, { version?: unknown; resolved?: unknown; integrity?: unknown } | undefined> } | null)
    ?.packages?.[`node_modules/${PACKAGE}`];
  const { version, resolved: url, integrity } = entry ?? {};
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+[\w.-]*$/.test(version)
    || typeof url !== "string" || !url.startsWith(`https://registry.npmjs.org/${PACKAGE}/`)
    || typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error(`package-lock.json does not pin ${PACKAGE} to a version, an npm address and a sha512`);
  }
  return { version, url, integrity };
}

let pin: ClaudePin | null | undefined;

/** What the build wrote (scripts/claude-pin.mjs), or the lock itself when run from source; undefined when there is neither. */
function claudePin(): ClaudePin | undefined {
  if (pin === undefined) {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const built = readJson(join(root, "claude-pin.json")) as ClaudePin | undefined;
    const lock = built ? undefined : readJson(join(root, "..", "package-lock.json"));
    pin = built ?? (lock === undefined ? null : claudePinFromLock(lock));
  }
  return pin ?? undefined;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

function claudeDir(tomoHome: string): string {
  return join(tomoHome, "data", "claude");
}

function claudePath(tomoHome: string, version: string): string {
  return join(claudeDir(tomoHome), version, "claude");
}

/** Where the downloaded program is, or will be once downloaded; undefined on a platform Tomo downloads none for. */
export function downloadedClaudePath(platform: string = process.platform, arch: string = process.arch): string | undefined {
  if (platform !== "darwin" || arch !== "arm64") return undefined;
  const pinned = claudePin();
  return pinned && claudePath(defaultRuntimePaths.tomoHome, pinned.version);
}

export function claudeInstalledAt(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** `untrusted`: what came is not what Anthropic published, and was deleted unrun. */
export type ClaudeInstallFailure = { kind: "untrusted"; check: "sha512" | "signature" } | { kind: "unreachable"; detail: string } | { kind: "disk_full" };

export class ClaudeInstallError extends Error {
  constructor(readonly failure: ClaudeInstallFailure, options?: ErrorOptions) {
    super(failure.kind === "untrusted" ? `the download failed its ${failure.check} check and was deleted`
      : failure.kind === "disk_full" ? "the disk is full" : `npm could not be reached (${failure.detail})`, options);
    this.name = "ClaudeInstallError";
  }
}

export interface InstallClaudeOptions {
  tomoHome?: string;
  pin?: ClaudePin;
  signal?: AbortSignal;
  /** Throws unless Anthropic signed the program at `path`. */
  checkSignature?: (path: string) => Promise<void>;
  lockPollMs?: number;
}

/**
 * Download, check, put in place; nothing to do when it is there. One process
 * at a time: another waits, then finds it done. The lock dies with its
 * process, and what a killed run left in staging goes before the next starts.
 */
export async function installClaude(options: InstallClaudeOptions = {}): Promise<void> {
  const { tomoHome = defaultRuntimePaths.tomoHome, signal, checkSignature = checkClaudeSignature } = options;
  const pinned = options.pin ?? claudePin();
  if (!pinned) throw new Error("this build of Tomo does not say which Claude Code to download");
  const target = claudePath(tomoHome, pinned.version);
  if (claudeInstalledAt(target)) return;
  const lock = await lockInstall(tomoHome, signal, options.lockPollMs);
  try {
    if (claudeInstalledAt(target)) return;
    // A restore swaps data/ whole; a folder made there now would be in its way.
    if (liveRestorePid(tomoHome) !== null) throw new Error("`tomo backup restore` is running; try again once it has finished");
    const staging = join(claudeDir(tomoHome), STAGING);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      const tarball = join(staging, "package.tgz");
      await download(pinned, tarball, signal);
      await run("/usr/bin/tar", ["-xzf", tarball, "-C", staging, "package/claude"]);
      const staged = join(staging, "package", "claude");
      await checkSignature(staged);
      // On the disk before the name is: after a power loss, a name with half a file behind it would pass for a good one.
      fsyncFileSync(staged);
      signal?.throwIfAborted();
      const dir = dirname(target);
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
      renameSync(staged, target);
      fsyncDirQuietly(dir);
      fsyncDirQuietly(dirname(dir));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (err) {
    throw isDiskFull(err) ? new ClaudeInstallError({ kind: "disk_full" }, { cause: err }) : err;
  } finally {
    lock.release();
  }
}

async function lockInstall(tomoHome: string, signal: AbortSignal | undefined, pollMs = LOCK_POLL_MS): Promise<MaintenanceLock> {
  // Beside data/, which a restore swaps.
  const path = join(tomoHome, "claude.lock");
  for (;;) {
    const lock = acquireMaintenanceLock(path);
    if (lock) return lock;
    await delay(pollMs, undefined, { signal });
  }
}

async function download({ url, integrity }: ClaudePin, to: string, signal: AbortSignal | undefined): Promise<void> {
  const unreachable = (err: unknown): ClaudeInstallError => {
    let cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    // One error per address tried, and no message of its own.
    if (cause instanceof AggregateError && cause.errors.length > 0) cause = cause.errors[0];
    return new ClaudeInstallError({ kind: "unreachable", detail: shortErrorMessage(cause) }, { cause: err });
  };
  const response = await fetch(url, { signal }).catch((err: unknown) => { throw unreachable(err); });
  const { body } = response;
  if (!response.ok || !body) throw unreachable(new Error(`HTTP ${response.status}`));
  const hash = createHash("sha512");
  await pipeline(async function* () {
    try {
      for await (const chunk of body) {
        hash.update(chunk);
        yield chunk;
      }
    } catch (err) {
      throw unreachable(err);
    }
  }, createWriteStream(to, { flags: "wx", mode: 0o600 }));
  if (`sha512-${hash.digest("base64")}` !== integrity) throw new ClaudeInstallError({ kind: "untrusted", check: "sha512" });
}

/** Also fails on a program changed after it was signed. */
export async function checkClaudeSignature(path: string): Promise<void> {
  try {
    await run("/usr/bin/codesign", ["--verify", "--strict", `-R=${SIGNED_BY_ANTHROPIC}`, path]);
  } catch (err) {
    throw new ClaudeInstallError({ kind: "untrusted", check: "signature" }, { cause: err });
  }
}

async function run(file: string, args: string[]): Promise<void> {
  await execFileP(file, args, { env: inheritedEnv() });
}

function isDiskFull(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ENOSPC" || /No space left on device/.test(errorMessage(err));
}

/** The other versions in place now. */
export function otherClaudeVersions(inUse: string): string[] {
  const versionDir = dirname(inUse);
  try {
    return readdirSync(dirname(versionDir)).map((name) => join(dirname(versionDir), name))
      .filter((dir) => dir !== versionDir && claudeInstalledAt(join(dir, "claude")));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
}
