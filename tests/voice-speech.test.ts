import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppleSpeechEngine, developerToolsInstalled, type ExecFn, type ExecResult } from "../src/voice/speech.js";

/** The developer tools are there: swiftc may run (see the header of src/voice/speech.ts: never the install dialog). */
const hasTools = async () => true;
const isExecutable = (path: string) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const fail = (stdout: string, code = 1): ExecResult => ({ code, stdout, stderr: "", timedOut: false });

let home: string;
let source: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tomo-speech-"));
  source = join(home, "tomo-speech.swift");
  writeFileSync(source, "// helper source");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A fake exec: swiftc "builds" by writing the -o file; the helper answers from `helper`. */
function fakeExec(helper: (args: readonly string[]) => ExecResult, ffmpeg?: (args: readonly string[]) => ExecResult): ExecFn & { calls: Array<{ file: string; args: readonly string[] }> } {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const fn = (async (file: string, args: readonly string[]) => {
    calls.push({ file, args });
    if (file.endsWith("swiftc")) {
      writeFileSync(args[args.indexOf("-o") + 1]!, "#!/bin/sh\n", { mode: 0o755 });
      return ok("");
    }
    if (file.endsWith("ffmpeg")) return ffmpeg ? ffmpeg(args) : fail("");
    return helper(args);
  }) as unknown as ExecFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

describe("AppleSpeechEngine", () => {
  it("builds the helper once, caches it under tomoHome, and reads its transcript", async () => {
    const exec = fakeExec(() => ok('{"text":"你好","locale":"zh-CN"}\n'));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    expect(await engine.transcribe("/a.caf", "zh-CN")).toEqual({ ok: true, text: "你好", locale: "zh-CN" });
    expect(await engine.transcribe("/b.caf", "zh-CN")).toMatchObject({ ok: true });
    const builds = exec.calls.filter((c) => c.file.endsWith("swiftc"));
    expect(builds).toHaveLength(1);
    expect(builds[0]!.args).toEqual(expect.arrayContaining(["-parse-as-library", source]));
    const runs = exec.calls.filter((c) => !c.file.endsWith("swiftc"));
    expect(runs[0]!.file).toContain(join(home, "cache", "speech", "tomo-speech-"));
    expect(runs[0]!.args).toEqual(["transcribe", "/a.caf", "zh-CN"]);

    // A second engine (a restart) finds the cached binary and builds nothing.
    const again = fakeExec(() => ok('{"text":"x","locale":"en-US"}'));
    await new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec: again, ffmpeg: null }).transcribe("/c.caf", "en-US");
    expect(again.calls.filter((c) => c.file.endsWith("swiftc"))).toHaveLength(0);
  });

  it("builds again when the cached helper was deleted mid-run, or is left unusable across a restart", async () => {
    let spawnFails = 0;
    const exec = fakeExec(() => spawnFails-- > 0
      ? { code: null, stdout: "", stderr: "spawn EACCES", timedOut: false, spawnError: "EACCES" }
      : ok('{"text":"hi","locale":"en-US"}'));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    expect(await engine.transcribe("/a.caf", "en-US")).toMatchObject({ ok: true });
    const bin = exec.calls.find((c) => c.args[0] === "transcribe")!.file;

    // Deleted while Tomo runs: not run from memory, built again.
    rmSync(bin);
    expect(await engine.transcribe("/b.caf", "en-US")).toMatchObject({ ok: true });
    expect(exec.calls.filter((c) => c.file.endsWith("swiftc"))).toHaveLength(2);

    // Not executable in the cache at the next start: replaced, not used.
    chmodSync(bin, 0o644);
    const restart = fakeExec(() => ok('{"text":"hi","locale":"en-US"}'));
    expect(await new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec: restart, ffmpeg: null }).transcribe("/c.caf", "en-US")).toMatchObject({ ok: true });
    expect(restart.calls.filter((c) => c.file.endsWith("swiftc"))).toHaveLength(1);

    // Present but refused by the system at launch: dropped, rebuilt once, run again.
    spawnFails = 1;
    const fresh = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    const before = exec.calls.length;
    expect(await fresh.transcribe("/d.caf", "en-US")).toMatchObject({ ok: true });
    expect(exec.calls.slice(before).map((c) => c.file.endsWith("swiftc") ? "build" : c.args[0])).toEqual(["transcribe", "build", "transcribe"]);
  });

  it.each(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"])("a spawn that fails for want of a resource (%s) fails that one call: the helper is kept, not rebuilt", async (errno) => {
    let busy = false;
    const exec = fakeExec(() => busy
      ? { code: null, stdout: "", stderr: `spawn ${errno}`, timedOut: false, spawnError: errno }
      : ok('{"text":"hi","locale":"en-US"}'));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    expect(await engine.transcribe("/a.caf", "en-US")).toMatchObject({ ok: true });
    const bin = exec.calls.find((c) => c.args[0] === "transcribe")!.file;
    busy = true;
    expect(await engine.transcribe("/b.caf", "en-US")).toMatchObject({ ok: false });
    expect(isExecutable(bin)).toBe(true);
    busy = false;
    // The next message runs the same helper at once: no rebuild, no ten-minute pause.
    expect(await engine.transcribe("/c.caf", "en-US")).toMatchObject({ ok: true });
    expect(exec.calls.filter((c) => c.file.endsWith("swiftc"))).toHaveLength(1);
  });

  it("two runs that cannot launch the same helper share one rebuild; the later one does not delete it", async () => {
    let rebuilt!: () => void;
    const rebuiltOnce = new Promise<void>((resolve) => { rebuilt = resolve; });
    const refused: ExecResult = { code: null, stdout: "", stderr: "spawn EACCES", timedOut: false, spawnError: "EACCES" };
    let launches = 0;
    const exec = fakeExec((() => {
      launches++;
      if (launches === 2) return refused; // run A: refused at once
      // Run B launched the same stale helper, but its refusal only lands after A's rebuild.
      if (launches === 3) return rebuiltOnce.then(() => refused);
      return ok('{"text":"hi","locale":"en-US"}');
    }) as unknown as (args: readonly string[]) => ExecResult);
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    expect(await engine.transcribe("/warm.caf", "en-US")).toMatchObject({ ok: true });
    const a = engine.transcribe("/a.caf", "en-US");
    const b = engine.transcribe("/b.caf", "en-US");
    expect(await a).toMatchObject({ ok: true });
    rebuilt();
    expect(await b).toMatchObject({ ok: true });
    expect(exec.calls.filter((c) => c.file.endsWith("swiftc"))).toHaveLength(2);
    const bin = exec.calls.find((c) => c.args[0] === "transcribe")!.file;
    expect(isExecutable(bin)).toBe(true);
  });

  it("never runs the swiftc shim without the developer tools (it would open macOS's install dialog), and still uses a helper already built", async () => {
    const exec = fakeExec(() => ok('{"text":"hi","locale":"en-US"}'));
    const noTools = vi.fn(async () => false);
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: noTools, source, exec, ffmpeg: null });
    expect(await engine.binary()).toBeNull();
    expect(await engine.transcribe("/a.caf", "en-US")).toEqual({ ok: false, reason: "helper-unavailable" });
    expect(await engine.supportedLocales()).toBeNull();
    expect(noTools).toHaveBeenCalledTimes(1);
    expect(exec.calls).toHaveLength(0);
    // A check that fails counts as no tools.
    const broken = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: () => Promise.reject(new Error("spawn failed")), source, exec, ffmpeg: null });
    expect(await broken.binary()).toBeNull();
    expect(exec.calls).toHaveLength(0);

    // Built earlier (the tools were removed since): used, and the tools are not asked about.
    await new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null }).binary();
    const later = vi.fn(async () => false);
    const cached = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: later, source, exec, ffmpeg: null });
    expect(await cached.transcribe("/b.caf", "en-US")).toMatchObject({ ok: true });
    expect(later).not.toHaveBeenCalled();
  });

  it("asks xcode-select, never swiftc, whether the developer tools are installed, and finds swiftc where it points", async () => {
    const asked: string[] = [];
    const answer = (result: ExecResult): ExecFn => async (file, args) => { asked.push([file, ...args].join(" ")); return result; };
    expect(await developerToolsInstalled(answer(fail("xcode-select: error: unable to get active developer directory", 2)))).toBe(false);
    expect(await developerToolsInstalled(answer({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: "ENOENT" }))).toBe(false);
    expect(await developerToolsInstalled(answer(ok(`${join(home, "gone")}\n`)))).toBe(false);
    const clt = join(home, "CommandLineTools");
    mkdirSync(join(clt, "usr", "bin"), { recursive: true });
    writeFileSync(join(clt, "usr", "bin", "swiftc"), "");
    expect(await developerToolsInstalled(answer(ok(`${clt}\n`)))).toBe(true);
    const xcode = join(home, "Xcode.app", "Contents", "Developer");
    mkdirSync(join(xcode, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin"), { recursive: true });
    writeFileSync(join(xcode, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swiftc"), "");
    expect(await developerToolsInstalled(answer(ok(`${xcode}\n`)))).toBe(true);
    expect(new Set(asked)).toEqual(new Set(["/usr/bin/xcode-select -p"]));
  });

  it("is unavailable off macOS without running anything", async () => {
    const exec = fakeExec(() => ok("{}"));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "linux", source, exec, ffmpeg: null });
    expect(await engine.transcribe("/a.ogg", "en-US")).toEqual({ ok: false, reason: "unsupported-platform" });
    expect(await engine.supportedLocales()).toBeNull();
    expect(exec.calls).toHaveLength(0);
  });

  it("does not try to build again on every message after a failed build", async () => {
    let now = 1_000;
    const exec = vi.fn<ExecFn>(async () => fail("", 1));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null, now: () => now });
    expect(await engine.transcribe("/a.caf", "en-US")).toEqual({ ok: false, reason: "helper-unavailable" });
    expect(await engine.transcribe("/a.caf", "en-US")).toEqual({ ok: false, reason: "helper-unavailable" });
    expect(exec).toHaveBeenCalledTimes(1);
    now += 11 * 60_000;
    await engine.transcribe("/a.caf", "en-US");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("reports the helper's error code, and a timeout as such", async () => {
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, ffmpeg: null,
      exec: fakeExec(() => fail('{"error":"unsupported-locale","message":"no xx-YY"}')) });
    expect(await engine.transcribe("/a.caf", "xx-YY")).toEqual({ ok: false, reason: "unsupported-locale", detail: "no xx-YY" });
    const slow = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, ffmpeg: null,
      exec: fakeExec(() => ({ code: null, stdout: "", stderr: "", timedOut: true })) });
    expect(await slow.transcribe("/a.caf", "en-US")).toEqual({ ok: false, reason: "timeout" });
  });

  it("retries a file Core Audio cannot read through ffmpeg, as WAV", async () => {
    const helper = vi.fn((args: readonly string[]) => args[1]!.endsWith(".wav")
      ? ok('{"text":"hello","locale":"en-US"}') : fail('{"error":"unreadable-audio","message":"fmt?"}'));
    const ffmpeg = vi.fn((args: readonly string[]) => { writeFileSync(args.at(-1)!, "RIFF"); return ok(""); });
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, ffmpeg: "/usr/bin/ffmpeg", exec: fakeExec(helper, ffmpeg) });
    expect(await engine.transcribe("/a.webm", "en-US")).toEqual({ ok: true, text: "hello", locale: "en-US" });
    expect(ffmpeg).toHaveBeenCalledTimes(1);
    expect(ffmpeg.mock.calls[0]![0]).toEqual(expect.arrayContaining(["-i", "/a.webm", "-ar", "16000"]));
  });

  it("stops waiting for a slow first build when its caller gives up, and the build carries on", async () => {
    let finishBuild!: () => void;
    const exec = vi.fn<ExecFn>(async (file, args) => {
      if (file.endsWith("swiftc")) {
        await new Promise<void>((resolve) => { finishBuild = resolve; });
        writeFileSync(args[args.indexOf("-o") + 1]!, "#!/bin/sh\n", { mode: 0o755 });
        return ok("");
      }
      return ok('{"text":"later","locale":"en-US"}');
    });
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, exec, ffmpeg: null });
    const controller = new AbortController();
    const first = engine.transcribe("/a.caf", "en-US", controller.signal);
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    controller.abort();
    expect(await first).toEqual({ ok: false, reason: "aborted" });
    finishBuild();
    expect(await engine.transcribe("/b.caf", "en-US")).toEqual({ ok: true, text: "later", locale: "en-US" });
    expect(exec.mock.calls.filter(([file]) => file.endsWith("swiftc"))).toHaveLength(1);
    // The helper run gets the caller's signal, so giving up kills it.
    const run = new AbortController();
    await engine.transcribe("/c.caf", "en-US", run.signal);
    expect(exec.mock.calls.at(-1)![3]).toBe(run.signal);
  });

  it("lists the supported locales once", async () => {
    const helper = vi.fn(() => ok('{"locales":["en-US","zh-CN"]}'));
    const engine = new AppleSpeechEngine({ tomoHome: home, platform: "darwin", developerTools: hasTools, source, ffmpeg: null, exec: fakeExec(helper) });
    expect(await engine.supportedLocales()).toEqual(["en-US", "zh-CN"]);
    expect(await engine.supportedLocales()).toEqual(["en-US", "zh-CN"]);
    expect(helper).toHaveBeenCalledTimes(1);
  });
});
