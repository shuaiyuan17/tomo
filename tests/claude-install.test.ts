/**
 * The Claude Code Tomo downloads (src/agent/claude-install.ts): only the
 * published bytes, signed by Anthropic, ever stand at the path that is run,
 * whatever stopped the download. Against a local server; the package is a small
 * stand-in, but for the signature cases, which read the real one where it is.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order = vi.hoisted(() => ({ onSync: undefined as ((path: string) => void) | undefined }));
vi.mock("../src/fs-utils.js", async (original) => {
  const real = await original<typeof import("../src/fs-utils.js")>();
  return { ...real, fsyncFileSync: (path: string) => { real.fsyncFileSync(path); order.onSync?.(path); } };
});

import { checkClaudeSignature, claudeInstalledAt, claudePinFromLock, installClaude, otherClaudeVersions, SIGNED_BY_ANTHROPIC, type ClaudePin } from "../src/agent/claude-install.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf-8"));
const PACKAGE = "@anthropic-ai/claude-agent-sdk-darwin-arm64";
const PROGRAM = `#!/bin/sh\necho "9.9.9 (Claude Code)"\n# ${"x".repeat(200_000)}\n`;

let home = "";
let tarball: Buffer;
let server: Server;
let requests = 0;
let serve: RequestListener;
let pin: ClaudePin;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "tomo-claude-install-"));
  const source = join(home, "source", "package");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "claude"), PROGRAM);
  chmodSync(join(source, "claude"), 0o755);
  writeFileSync(join(source, "package.json"), "{}");
  // Not gzip -9: the archive stays big enough to be cut in the middle.
  execFileSync("tar", ["-cf", join(home, "p.tar"), "-C", dirname(source), "package"]);
  execFileSync("gzip", ["-1", join(home, "p.tar")]);
  tarball = readFileSync(join(home, "p.tar.gz"));
  requests = 0;
  serve = (_req, res) => { res.end(tarball); };
  server = createServer((req, res) => { requests++; serve(req, res); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  pin = {
    version: "1.2.3",
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/claude.tgz`,
    integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
  };
});
afterEach(async () => {
  order.onSync = undefined;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(home, { recursive: true, force: true });
});

const tomoHome = () => join(home, ".tomo");
const folder = () => join(tomoHome(), "data", "claude");
const program = () => join(folder(), "1.2.3", "claude");
const signed = vi.fn(async (_path: string) => {});
const install = (more: Parameters<typeof installClaude>[0] = {}) => installClaude({ tomoHome: tomoHome(), pin, checkSignature: signed, lockPollMs: 5, ...more });
/** Nothing that could pass for a program, and nothing left lying about. */
const expectNothingLeft = () => {
  expect(claudeInstalledAt(program())).toBe(false);
  expect(existsSync(folder()) ? readdirSync(folder(), { recursive: true }).filter((name) => /claude$|tgz$/.test(String(name))) : []).toEqual([]);
};
beforeEach(() => { signed.mockReset(); signed.mockResolvedValue(undefined); });

describe("which program", () => {
  it("is the lockfile's: the version of the SDK this build runs on, from npm, by sha512", () => {
    const entry = lock.packages[`node_modules/${PACKAGE}`];
    const pinned = claudePinFromLock(lock);
    expect(pinned).toEqual({ version: entry.version, url: entry.resolved, integrity: entry.integrity });
    expect(pinned.version).toBe(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).dependencies["@anthropic-ai/claude-agent-sdk"]);
    expect(pinned.url).toBe(`https://registry.npmjs.org/${PACKAGE}/-/claude-agent-sdk-darwin-arm64-${pinned.version}.tgz`);
  });

  it.each([
    ["no entry", undefined],
    ["no hash", { integrity: undefined }],
    ["a weaker hash", { integrity: "sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=" }],
    ["another address", { resolved: "https://example.com/claude.tgz" }],
    ["a version that is a path", { version: "../../x" }],
  ])("a lock with %s fails the build", (_name, change) => {
    const entry = lock.packages[`node_modules/${PACKAGE}`];
    expect(() => claudePinFromLock({ packages: change ? { [`node_modules/${PACKAGE}`]: { ...entry, ...change } } : {} })).toThrow(/does not pin/);
  });
});

describe("the download", () => {
  it("puts the published program in place, unchanged and runnable, and leaves nothing beside it", async () => {
    await install();
    expect(readFileSync(program(), "utf-8")).toBe(PROGRAM);
    expect(execFileSync(program(), ["--version"], { encoding: "utf-8" })).toBe("9.9.9 (Claude Code)\n");
    expect(readdirSync(folder())).toEqual(["1.2.3"]);
    await install();
    expect(requests).toBe(1);
  });

  it("other bytes than the pinned ones are deleted before anything opens them", async () => {
    const other = Buffer.from(tarball);
    other[other.length - 1]! ^= 1;
    serve = (_req, res) => { res.end(other); };
    await expect(install()).rejects.toMatchObject({ failure: { kind: "untrusted", check: "sha512" } });
    expect(signed).not.toHaveBeenCalled();
    expectNothingLeft();
  });

  it("the signature is read in staging: until it is good, the path has nothing", async () => {
    signed.mockImplementation(async (path) => {
      expect(path).not.toBe(program());
      expect(readFileSync(path, "utf-8")).toBe(PROGRAM);
      expect(claudeInstalledAt(program())).toBe(false);
      throw new Error("not Anthropic's");
    });
    await expect(install()).rejects.toThrow("not Anthropic's");
    expect(signed).toHaveBeenCalledTimes(1);
    expectNothingLeft();
  });

  it("is on the disk before it has its name (a power loss)", async () => {
    const seen: boolean[] = [];
    order.onSync = (path) => { if (path.endsWith("/claude")) seen.push(claudeInstalledAt(program())); };
    await install();
    expect(seen).toEqual([false]);
  });

  it.each<[string, RequestListener, RegExp]>([
    ["the connection drops half way", (_req, res) => { res.writeHead(200, { "content-length": tarball.length }); res.write(tarball.subarray(0, tarball.length / 2), () => res.destroy()); }, /npm could not be reached/],
    ["npm answers with an error", (_req, res) => { res.writeHead(503).end("busy"); }, /HTTP 503/],
  ])("%s: it fails, and the next try starts over", async (_name, broken, message) => {
    const good = serve;
    serve = broken;
    await expect(install()).rejects.toThrow(message);
    expectNothingLeft();
    serve = good;
    await install();
    expect(readFileSync(program(), "utf-8")).toBe(PROGRAM);
  });

  it("offline: says so", async () => {
    await expect(install({ pin: { ...pin, url: "http://127.0.0.1:1/x.tgz" } })).rejects.toMatchObject({ failure: { kind: "unreachable" } });
    expectNothingLeft();
  });

  it("no address answers: the reason is the first one's, not \"AggregateError\"", async () => {
    const tried = new AggregateError([new Error("connect ETIMEDOUT 192.0.2.1:443"), new Error("connect ENETUNREACH")]);
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed", { cause: tried }));
    await expect(install()).rejects.toMatchObject({ failure: { kind: "unreachable", detail: "connect ETIMEDOUT 192.0.2.1:443" } });
    fetched.mockRestore();
  });

  it("the disk is full: says so, and gives back what it took", async () => {
    signed.mockRejectedValue(Object.assign(new Error("write"), { code: "ENOSPC" }));
    await expect(install()).rejects.toMatchObject({ failure: { kind: "disk_full" } });
    expectNothingLeft();
  });

  it("stopped half way: nothing is put in place", async () => {
    const stop = new AbortController();
    signed.mockImplementation(async () => { stop.abort(); });
    await expect(install({ signal: stop.signal })).rejects.toThrow();
    expectNothingLeft();
  });

  it("two at once: one downloads, both have it", async () => {
    await Promise.all([install(), install(), install()]);
    expect(requests).toBe(1);
    expect(claudeInstalledAt(program())).toBe(true);
  });

  it("another process is downloading, and is killed: this one waits, then starts over", async () => {
    // The child's request never ends; ours does.
    const good = serve;
    let childAsked!: () => void;
    const asked = new Promise<void>((resolve) => { childAsked = resolve; });
    serve = (_req, res) => { serve = good; res.write(tarball.subarray(0, 100)); childAsked(); };
    const module = pathToFileURL(join(ROOT, "src/agent/claude-install.ts")).href;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `const { installClaude } = await import(${JSON.stringify(module)}); await installClaude(${JSON.stringify({ tomoHome: tomoHome(), pin })});`], { cwd: ROOT, stdio: "ignore" });
    try {
      await asked;
      const ours = install();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(requests).toBe(1);
      expect(readdirSync(join(folder(), "staging"))).toEqual(["package.tgz"]);
      child.kill("SIGKILL");
      await ours;
    } finally {
      child.kill("SIGKILL");
    }
    expect(requests).toBe(2);
    expect(readFileSync(program(), "utf-8")).toBe(PROGRAM);
    expect(readdirSync(folder())).toEqual(["1.2.3"]);
  });

  it("does not make data/ while a restore is swapping it", async () => {
    mkdirSync(tomoHome(), { recursive: true });
    writeFileSync(join(tomoHome(), "restore.lock"), `${process.pid}\n`);
    await expect(install()).rejects.toThrow(/restore/);
    expect(existsSync(join(tomoHome(), "data"))).toBe(false);
    expect(requests).toBe(0);
  });

  it("leaves other versions alone, and names them", async () => {
    mkdirSync(join(folder(), "1.0.0"), { recursive: true });
    writeFileSync(join(folder(), "1.0.0", "claude"), "old");
    await install();
    expect(otherClaudeVersions(program())).toEqual([join(folder(), "1.0.0")]);
    expect(readFileSync(join(folder(), "1.0.0", "claude"), "utf-8")).toBe("old");
  });
});

describe.runIf(process.platform === "darwin")("the signature", () => {
  const official = join(ROOT, "node_modules", PACKAGE, "claude");

  it.runIf(existsSync(official))("accepts the program Anthropic published", async () => {
    await checkClaudeSignature(official);
  });

  // No other program is signed with only one of these wrong, so the requirement itself is what is looked at.
  it("asks for Anthropic's Team ID", () => {
    expect(SIGNED_BY_ANTHROPIC.split(" and ")).toContain('certificate leaf[subject.OU] = "Q6L2SF6YDW"');
  });

  it("asks for Claude Code's identifier", () => {
    expect(SIGNED_BY_ANTHROPIC.split(" and ")).toContain('identifier "com.anthropic.claude-code"');
  });

  it("refuses one signed by somebody else, one signed by nobody, and one that is no program", async () => {
    const own = join(home, "own");
    writeFileSync(own, readFileSync("/bin/echo"));
    execFileSync("codesign", ["--force", "-s", "-", "-i", "com.anthropic.claude-code", own], { stdio: "ignore" });
    const text = join(home, "text");
    writeFileSync(text, PROGRAM);
    for (const path of ["/bin/ls", own, text]) {
      await expect(checkClaudeSignature(path), path).rejects.toMatchObject({ failure: { kind: "untrusted", check: "signature" } });
    }
  });
});
