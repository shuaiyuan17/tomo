import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceNotWantedError, type SendVoiceOptions } from "../src/channels/types.js";
import {
  createVoiceReplier,
  estimateSpokenSeconds,
  parseSayVoices,
  pickSayVoice,
  SayVoiceSynthesizer,
  speakableText,
  speaksWhole,
  speechLocaleFor,
  voiceReplyAlone,
  type VoiceSynthesizer,
} from "../src/voice/reply.js";
import type { ExecFn, ExecResult } from "../src/voice/speech.js";

/** A picture that is there: a `MEDIA:` line naming a missing file is only text. */
const PIC = join(mkdtempSync(join(tmpdir(), "voice-pic-")), "chart.png");
writeFileSync(PIC, "x");

const SAY_VOICES = `Albert              en_US    # Hello! My name is Albert.
Daniel              en_GB    # Hello! My name is Daniel.
Eddy (English (US)) en_US    # Hello! My name is Eddy.
Eddy (Chinese (China mainland)) zh_CN    # 你好！我叫Eddy。
Grandma (Chinese (China mainland)) zh_CN    # 你好！我叫Grandma。
Meijia              zh_TW    # 你好，我叫美佳。
Samantha (English (US)) en_US    # Hello! My name is Samantha.
Sinji               zh_HK    # 你好！我叫善怡。
Tingting            zh_CN    # 你好！我叫婷婷。
Zarvox              en_US    # Hello! My name is Zarvox.
`;

describe("speakableText", () => {
  it("reads the prose: no tags, code, tables or URLs; link labels and inline code kept", () => {
    const reply = [
      "## Done",
      "Merged **#945** — see [the PR](https://github.com/x/y/pull/945) and `npm test`.",
      "```ts",
      "const secret = 1;",
      "```",
      "| a | b |",
      "|---|---|",
      "- one item",
      "More at https://example.com/page.",
      `MEDIA:${PIC}`,
      "STICKER:CAACAgQ",
    ].join("\n");
    const text = speakableText(reply)!;
    expect(text).toContain("Done");
    expect(text).toContain("Merged #945 — see the PR and npm test.");
    expect(text).toContain("one item");
    expect(text).not.toMatch(/secret|MEDIA|STICKER|https?:|\||```|\*\*|##/);
  });

  it("has nothing to say for a reply that is only code or links", () => {
    expect(speakableText("```sh\nls -la\n```")).toBeNull();
    expect(speakableText(`https://example.com\nMEDIA:${PIC}`)).toBeNull();
  });

  it("cuts a long reply at a sentence end within the cap", () => {
    const long = Array.from({ length: 60 }, (_, i) => `这是第${i}句话，内容稍微长一点。`).join("");
    const text = speakableText(long, 30)!;
    expect(estimateSpokenSeconds(text)).toBeLessThanOrEqual(30);
    expect(text.endsWith("。")).toBe(true);
    expect(text.length).toBeGreaterThan(50);
  });
});

describe("speechLocaleFor", () => {
  it("follows the setting unless the reply is plainly in the other script", () => {
    expect(speechLocaleFor("好的，我马上处理这个问题", "en-US")).toBe("zh-CN");
    expect(speechLocaleFor("On it, merging now.", "zh-CN")).toBe("en-US");
    expect(speechLocaleFor("好的，PR 已经 merge 了", "zh-CN")).toBe("zh-CN");
    expect(speechLocaleFor("Sounds good", "en-GB")).toBe("en-GB");
  });
});

describe("pickSayVoice", () => {
  const voices = parseSayVoices(SAY_VOICES);
  it("parses names with spaces and parentheses", () => {
    expect(voices).toContainEqual({ name: "Eddy (Chinese (China mainland))", locale: "zh_CN" });
    expect(voices).toContainEqual({ name: "Tingting", locale: "zh_CN" });
  });
  it("picks the usual voice of the locale, never a novelty one", () => {
    expect(pickSayVoice("zh-CN", voices)).toBe("Tingting");
    expect(pickSayVoice("zh-TW", voices)).toBe("Meijia");
    expect(pickSayVoice("yue-CN", voices)).toBe("Sinji");
    expect(pickSayVoice("en-US", voices)).toBe("Samantha (English (US))");
    expect(pickSayVoice("en-GB", voices)).toBe("Daniel");
    expect(pickSayVoice("en-AU", voices)).toBe("Daniel");
    expect(pickSayVoice("xx-YY", voices)).toBeUndefined();
    expect(pickSayVoice("en-US", parseSayVoices("Zarvox              en_US    # Hello!\n"))).toBeUndefined();
  });
});

describe("SayVoiceSynthesizer", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-voice-reply-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });

  it("says the text from a file with the locale's voice, then makes an M4A", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const exec: ExecFn = async (file, args) => {
      calls.push({ file, args });
      if (args[0] === "-v" && args[1] === "?") return ok(SAY_VOICES);
      if (file.endsWith("say")) writeFileSync(args[args.indexOf("-o") + 1]!, "aiff");
      if (file.endsWith("afconvert")) writeFileSync(args.at(-1)!, "m4a");
      return ok();
    };
    const synth = new SayVoiceSynthesizer({ dir: join(dir, "out"), platform: "darwin", exec, ffmpeg: null });
    const path = await synth.synthesize("-n 你好", "zh-CN");
    expect(path).toMatch(/\.m4a$/);
    expect(existsSync(path!)).toBe(true);
    const say = calls.find((c) => c.file.endsWith("say") && c.args.includes("-o"))!;
    expect(say.args.slice(0, 2)).toEqual(["-v", "Tingting"]);
    expect(say.args).toContain("-f");
    expect(say.args).not.toContain("-n 你好");
    expect(calls.find((c) => c.file.endsWith("afconvert"))!.args).toEqual(expect.arrayContaining(["-f", "m4af", "-d", "aac"]));
    // Only the M4A is left behind.
    expect(readdirSync(join(dir, "out"))).toEqual([path!.split("/").at(-1)]);
    expect(await synth.toOggOpus(path!)).toBeNull();
  });

  it("leaves nothing when afconvert fails half way", async () => {
    const exec: ExecFn = async (file, args) => {
      if (args[0] === "-v" && args[1] === "?") return ok(SAY_VOICES);
      if (file.endsWith("say")) writeFileSync(args[args.indexOf("-o") + 1]!, "aiff");
      if (file.endsWith("afconvert")) { writeFileSync(args.at(-1)!, "partial"); return { code: 1, stdout: "", stderr: "boom", timedOut: false }; }
      return ok();
    };
    const out = join(dir, "out");
    expect(await new SayVoiceSynthesizer({ dir: out, platform: "darwin", exec, ffmpeg: null }).synthesize("hi", "en-US")).toBeNull();
    expect(readdirSync(out)).toEqual([]);
  });

  it("clears old replies when it starts, without waiting for the next voice message", async () => {
    const out = join(dir, "out");
    mkdirSync(out);
    const old = join(out, "tomo-voice-old.m4a");
    const fresh = join(out, "tomo-voice-new.m4a");
    writeFileSync(old, "x"); writeFileSync(fresh, "y");
    const twoHoursAgo = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    const synth = new SayVoiceSynthesizer({ dir: out, platform: "darwin", exec: vi.fn<ExecFn>(), ffmpeg: null });
    synth.startSweeping();
    try {
      await vi.waitFor(() => expect(readdirSync(out)).toEqual(["tomo-voice-new.m4a"]));
    } finally { synth.stopSweeping(); }
  });

  it("makes nothing off macOS", async () => {
    const exec = vi.fn<ExecFn>(async () => ok());
    expect(await new SayVoiceSynthesizer({ dir, platform: "linux", exec, ffmpeg: null }).synthesize("hi", "en-US")).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });
});

const DM_ON = { language: "en-US", reply: true, replyInGroups: false };

describe("createVoiceReplier", () => {
  const synth = (path: string | null): VoiceSynthesizer & { said: Array<{ text: string; locale: string }> } => {
    const said: Array<{ text: string; locale: string }> = [];
    return { said, synthesize: async (text, locale) => { said.push({ text, locale }); return path; }, toOggOpus: async () => null };
  };

  it("speaks the reply into a channel that can send voice", async () => {
    const s = synth("/tmp/r.m4a");
    const sendVoice = vi.fn(async () => {});
    const ok = await createVoiceReplier(s, () => ({ language: "zh-CN", reply: true, replyInGroups: false }))({ channel: { name: "imessage", sendVoice }, chatId: "c", isGroup: false }, `好的，马上合并。\nMEDIA:${PIC}`);
    expect(ok).toBe("/tmp/r.m4a");
    expect(s.said).toEqual([{ text: "好的，马上合并。", locale: "zh-CN" }]);
    expect(sendVoice).toHaveBeenCalledWith("c", "/tmp/r.m4a", expect.anything());
  });

  it("speaks nothing when voice.reply is off, and again once it is back on", async () => {
    const s = synth("/tmp/r.m4a");
    const sendVoice = vi.fn(async () => {});
    const voice = { language: "en-US", reply: false, replyInGroups: false };
    const replier = createVoiceReplier(s, () => voice);
    const target = { channel: { name: "imessage", sendVoice }, chatId: "c", isGroup: false };
    expect(await replier(target, "hi")).toBeNull();
    expect(s.said).toEqual([]);
    expect(sendVoice).not.toHaveBeenCalled();
    voice.reply = true;
    expect(await replier(target, "hi")).toBe("/tmp/r.m4a");
  });

  it("gates on the kind of chat: by default a DM speaks and a group does not", async () => {
    const s = synth("/tmp/r.m4a");
    const sendVoice = vi.fn(async (_chatId: string, _audio: string) => {});
    const voice = { language: "en-US", reply: true, replyInGroups: false };
    const replier = createVoiceReplier(s, () => voice);
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "-100", isGroup: true }, "hi")).toBeNull();
    expect(sendVoice).not.toHaveBeenCalled();
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "1", isGroup: false }, "hi")).toBe("/tmp/r.m4a");
    voice.replyInGroups = true;
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "-100", isGroup: true }, "hi")).toBe("/tmp/r.m4a");
    expect(sendVoice.mock.calls.map((c) => c[0])).toEqual(["1", "-100"]);
  });

  it("keeps the two switches apart: voice.reply off and voice.replyInGroups on speaks in a group only", async () => {
    const s = synth("/tmp/r.m4a");
    const sendVoice = vi.fn(async (_chatId: string, _audio: string) => {});
    const replier = createVoiceReplier(s, () => ({ language: "en-US", reply: false, replyInGroups: true }));
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "1", isGroup: false }, "hi")).toBeNull();
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "-100", isGroup: true }, "hi")).toBe("/tmp/r.m4a");
    expect(sendVoice.mock.calls.map((c) => c[0])).toEqual(["-100"]);
  });

  it("keeps a group's voice reply short", async () => {
    const s = synth("/tmp/r.m4a");
    const long = Array.from({ length: 40 }, () => "This is a fairly long sentence for the group.").join(" ");
    await createVoiceReplier(s, () => ({ language: "en-US", reply: true, replyInGroups: true }))({ channel: { name: "telegram", sendVoice: async () => {} }, chatId: "g", isGroup: true }, long);
    expect(estimateSpokenSeconds(s.said[0]!.text)).toBeLessThanOrEqual(30);
  });

  it("does nothing for a channel without voice, a reply with nothing to say, or a failed synthesis; never throws", async () => {
    const s = synth(null);
    const replier = createVoiceReplier(s, () => DM_ON);
    expect(await replier({ channel: { name: "x" }, chatId: "c", isGroup: false }, "hi")).toBeNull();
    expect(await replier({ channel: { name: "x", sendVoice: async () => {} }, chatId: "c", isGroup: false }, "```\ncode\n```")).toBeNull();
    expect(await replier({ channel: { name: "x", sendVoice: async () => {} }, chatId: "c", isGroup: false }, "hi")).toBeNull();
    const failing = createVoiceReplier(synth("/tmp/r.m4a"), () => DM_ON);
    expect(await failing({ channel: { name: "x", sendVoice: async () => { throw new Error("down"); } }, chatId: "c", isGroup: false }, "hi")).toBeNull();
  });
});

describe("voice alone", () => {
  const send = { sendVoice: async () => {} };
  const settings = { language: "en-US", reply: true, replyInGroups: true };
  it("goes alone in a private chat on iMessage and Telegram, by default and with an old config", () => {
    for (const name of ["imessage", "telegram"]) {
      expect(voiceReplyAlone(settings, { channel: { name, ...send }, chatId: "c", isGroup: false })).toBe(true);
      expect(voiceReplyAlone({ ...settings, replyTextToo: false }, { channel: { name, ...send }, chatId: "c", isGroup: false })).toBe(true);
    }
  });
  it("never in a group, on the web, without voice replies, without sendVoice, or with voice.replyTextToo on", () => {
    const dm = { channel: { name: "imessage", ...send }, chatId: "c", isGroup: false };
    expect(voiceReplyAlone(settings, { ...dm, isGroup: true })).toBe(false);
    expect(voiceReplyAlone(settings, { ...dm, channel: { name: "web", ...send } })).toBe(false);
    expect(voiceReplyAlone({ ...settings, reply: false }, dm)).toBe(false);
    expect(voiceReplyAlone(settings, { ...dm, channel: { name: "imessage" } })).toBe(false);
    expect(voiceReplyAlone({ ...settings, replyTextToo: true }, dm)).toBe(false);
  });
  it("is never there where no speech can be made (not macOS)", () => {
    const dm = { channel: { name: "telegram", ...send }, chatId: "c", isGroup: false };
    const linux = createVoiceReplier(new SayVoiceSynthesizer({ dir: "/nonexistent", platform: "linux", ffmpeg: null }), () => settings);
    expect(linux.aloneIn?.(dm)).toBe(false);
    expect(linux.speaksIn?.(false)).toBe(false);
    const mac = createVoiceReplier(new SayVoiceSynthesizer({ dir: "/nonexistent", platform: "darwin", ffmpeg: null }), () => settings);
    expect(mac.aloneIn?.(dm)).toBe(true);
    expect(mac.speaksIn?.(false)).toBe(true);
  });

  it("the replier answers by the live settings", () => {
    let textToo = false;
    const replier = createVoiceReplier({ synthesize: async () => null, toOggOpus: async () => null }, () => ({ ...settings, replyTextToo: textToo }));
    const dm = { channel: { name: "telegram", ...send }, chatId: "c", isGroup: false };
    expect(replier.aloneIn?.(dm)).toBe(true);
    expect(replier.speaksIn?.(false)).toBe(true);
    expect(replier.speaksIn?.(true)).toBe(true);
    textToo = true;
    expect(replier.aloneIn?.(dm)).toBe(false);
  });
  it("on the text-then-voice fallback, reads no code or table rows inside a quote or a list, nor a table without outer pipes", () => {
    const text = speakableText("Here:\n> ```\n> rm -rf build\n> ```\n- ```\n  npm test\n  ```\nname | size\n--- | ---\nalpha | 3\nDone.")!;
    expect(text).toContain("Here:");
    expect(text).toContain("Done.");
    expect(text).not.toMatch(/rm -rf|npm test|alpha|\||```/);
  });

  it("gives up on a voice not made in time (synthTimeoutMs): nothing sent, the late file deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-voice-late-"));
    const late = join(dir, "late.m4a");
    const sendVoice = vi.fn(async () => {});
    let made!: () => void;
    const madeNow = new Promise<void>((r) => { made = r; });
    const replier = createVoiceReplier({
      synthesize: async () => { await new Promise((r) => setTimeout(r, 60)); writeFileSync(late, "x"); made(); return late; },
      toOggOpus: async () => null,
    }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 10 })).toBeNull();
    await madeNow;
    await new Promise((r) => setTimeout(r, 20));
    expect(sendVoice).not.toHaveBeenCalled();
    expect(existsSync(late)).toBe(false);
    // In time: sent as usual.
    const quick = createVoiceReplier({ synthesize: async () => "/tmp/q.m4a", toOggOpus: async () => null }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    expect(await quick({ channel: { name: "telegram", sendVoice }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 1000 })).toBe("/tmp/q.m4a");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a table inside a code block is not a table of the prose: a |x| line is still read", () => {
    const text = speakableText("Use this:\n```\n| a | b |\n|---|---|\n```\nThe norm |x| is one.")!;
    expect(text).toContain("The norm |x| is one.");
  });

  it("gives up on a voice no longer wanted (shouldSend) without waiting out the cap: nothing sent, the file deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-voice-gone-"));
    const file = join(dir, "gone.m4a");
    const sendVoice = vi.fn(async () => {});
    let wanted = true;
    let made!: () => void;
    let isMade = false;
    const madeNow = new Promise<void>((r) => { made = r; });
    const replier = createVoiceReplier({
      synthesize: async () => { await new Promise((r) => setTimeout(r, 700)); writeFileSync(file, "x"); isMade = true; made(); return file; },
      toOggOpus: async () => null,
    }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    setTimeout(() => { wanted = false; }, 50);
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 20_000, shouldSend: () => wanted })).toBeNull();
    // Before the voice was made, not by the clock: timers fire in order however loaded the machine.
    expect(isMade).toBe(false);
    await madeNow;
    await new Promise((r) => setTimeout(r, 20));
    expect(sendVoice).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not send a voice given up on once it is made; hands shouldSend to the channel for after its conversion", async () => {
    const sendVoice = vi.fn(async () => {});
    const replier = createVoiceReplier({ synthesize: async () => "/tmp/made.m4a", toOggOpus: async () => null }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    expect(await replier({ channel: { name: "telegram", sendVoice }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 1000, shouldSend: () => false })).toBeNull();
    expect(sendVoice).not.toHaveBeenCalled();
    const shouldSend = () => true;
    await replier({ channel: { name: "telegram", sendVoice }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 1000, shouldSend });
    expect(sendVoice).toHaveBeenCalledWith("c", "/tmp/made.m4a", expect.objectContaining({ shouldSend }));
  });

  it("counts the Ogg/Opus copy in the cap: past it the channel gets null (and sends the M4A)", async () => {
    let ogg: string | null | undefined;
    let oggMade = false;
    const replier = createVoiceReplier({
      synthesize: async () => { await new Promise((r) => setTimeout(r, 30)); return "/tmp/made.m4a"; },
      toOggOpus: async () => { await new Promise((r) => setTimeout(r, 500)); oggMade = true; return "/tmp/made.ogg"; },
    }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    await replier({ channel: { name: "telegram", sendVoice: async (_c, path, o) => { ogg = await o?.toOggOpus?.(path); } }, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 100 });
    expect(ogg).toBeNull();
    // Given up at the cap, before the copy was done.
    expect(oggMade).toBe(false);
  });

  it("a voice given up on during the channel's conversion: the M4A and the Ogg copy deleted, no failure logged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-voice-conv-"));
    const m4a = join(dir, "r.m4a");
    const ogg = join(dir, "r.ogg");
    let wanted = true;
    const replier = createVoiceReplier({
      synthesize: async () => { writeFileSync(m4a, "m"); return m4a; },
      toOggOpus: async () => { writeFileSync(ogg, "o"); wanted = false; return ogg; },
    }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
    const { log } = await import("../src/logger.js");
    const warn = vi.spyOn(log, "warn");
    const channel = {
      name: "telegram",
      sendVoice: async (_c: string, path: string, o?: SendVoiceOptions) => {
        await o?.toOggOpus?.(path);
        if (o?.shouldSend && !o.shouldSend()) throw new VoiceNotWantedError();
      },
    };
    expect(await replier({ channel, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 5000, shouldSend: () => wanted })).toBeNull();
    expect(existsSync(m4a)).toBe(false);
    expect(existsSync(ogg)).toBe(false);
    expect(warn.mock.calls.map((c) => String(c[1]))).not.toContain("Voice reply could not be sent");
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a conversion that rejects inside the cap is no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const replier = createVoiceReplier({
        synthesize: async () => "/tmp/r.m4a",
        toOggOpus: () => Promise.reject(new Error("ffmpeg died")),
      }, () => ({ language: "en-US", reply: true, replyInGroups: false }));
      const channel = { name: "telegram", sendVoice: async (_c: string, path: string, o?: SendVoiceOptions) => { await o?.toOggOpus?.(path).catch(() => null); } };
      expect(await replier({ channel, chatId: "c", isGroup: false }, "Hi.", { synthTimeoutMs: 5000 })).toBe("/tmp/r.m4a");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("refuses an email address and reads an @mention", () => {
    expect(speaksWhole("Write to someone@example.co.uk about it")).toBe(false);
    expect(speaksWhole("Ask @alice about it")).toBe(true);
  });

  it("reads what only looks like a fence or a table row", () => {
    expect(speaksWhole("~~~开心~~~ 好的")).toBe(true);
    expect(speakableText("~~~开心~~~\n好的，马上合并。")).toContain("好的，马上合并。");
    expect(speaksWhole("The norm |x| is one.")).toBe(true);
    expect(speakableText("|x|\nis the norm.")).toContain("is the norm.");
    expect(speaksWhole("Node.js 24, e.g. version 1.2, is fine.")).toBe(true);
  });

  it("speaks a plain reply whole", () => {
    expect(speaksWhole("Sure, merging it now. **Done** by `five`.")).toBe(true);
    expect(speaksWhole("好的，马上合并。\n\n- 第一\n- 第二")).toBe(true);
  });
  it.each([
    "See https://example.com",
    "See www.example.com",
    "See [the PR](https://example.com/1)",
    "![chart](chart.png)",
    "```\nnpm test\n```",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "a | b\n--- | ---\n1 | 2",
    "| only |\n| :---: |",
    "> | a | b |\n> |---|---|",
    "- ```\n  npm test\n  ```",
    "> ```\n> npm test\n> ```",
    "It is at github.com/x/y",
    "Open localhost:9465/chat",
    "Try 192.168.1.20 now",
    "Write to mailto:someone",
    "It is on example.com",
    `Here.\nMEDIA:${PIC}`,
    "```\nonly code\n```",
    "长".repeat(400),
  ])("does not speak %j whole", (reply) => {
    expect(speaksWhole(reply)).toBe(false);
  });
});
