import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../logger.js";
import { extractAttachments } from "../agent/text-utils.js";
import { findFfmpeg } from "../ffmpeg.js";
import { execWithTimeout, type ExecFn } from "./speech.js";
import { formatTomoEvent } from "../tomo-event.js";
import { VoiceNotWantedError, type SendVoiceOptions } from "../channels/types.js";

/**
 * VOICE IN, VOICE OUT. When the message a turn answers was spoken (a voice
 * note: `IncomingMessage.voice`), the reply goes out as a spoken audio
 * message, made on this Mac with `say` and `afconvert` (no service, nothing
 * leaves the Mac).
 *
 * VOICE INSTEAD OF TEXT, BLOCK BY BLOCK. In a private chat on iMessage or
 * Telegram (`voice.replyTextToo` off, the default; `VoiceReplier.aloneIn`)
 * each reply block is decided as it ships (TurnRunner): one the voice can
 * say whole (`speaksWhole`: no link, code, table or attachment, within the
 * spoken cap) goes out as a voice message in place of its text; one it
 * cannot, or whose voice was not made in {@link VOICE_BLOCK_SYNTH_TIMEOUT_MS}
 * or not sent, goes out as text. Nothing is held: each block keeps the
 * delivery rules of any other. The transcript, and so the web history, keeps
 * the text either way. Everywhere else (a group, the web and app,
 * `voice.replyTextToo` on) the reply goes out as text first and then, once
 * the turn is over, also as voice.
 *
 * WHAT IS READ ALOUD (`speakableText`): the reply's prose only.
 * - `MEDIA:` / `STICKER:` tags are dropped; so are fenced code blocks and
 *   tables (nobody wants a diff read out), and bare URLs.
 * - Markdown is reduced to its words: `[label](url)` reads as "label", inline
 *   code keeps its text, emphasis, heading and quote marks and list bullets go.
 * - Long replies are cut to about {@link DM_MAX_SPOKEN_SECONDS} seconds of
 *   speech ({@link GROUP_MAX_SPOKEN_SECONDS} in a group), at the last sentence
 *   end before the limit when there is one. The full text is in the chat.
 * - Nothing left to say (a reply that was only code or links): no voice.
 *
 * WHICH VOICE: the system voice for `voice.language` (Tingting for zh-CN,
 * Samantha for en-US, ...; `pickSayVoice`), except that a reply written in
 * the other script than the setting expects is read by a voice for it: a
 * mostly-Chinese reply with an English setting gets a zh-CN voice, a reply
 * with no Chinese at all under a Chinese setting an en-US one.
 *
 * WHERE: a private chat speaks when `voice.reply` is on (default), a group
 * only when `voice.replyInGroups` is (default off; `voiceReplyAllowed`).
 *
 * WHAT THE MODEL IS TOLD: a turn answering a voice message that will be
 * spoken carries {@link voiceReplyNote} (prompt only): talk, keep it short,
 * no markdown, and send what cannot be read aloud (links, code, tables, long
 * lists) with send_message, which is never spoken, saying so in the reply.
 * The per-block fallback to text stays for a reply that has such things anyway.
 *
 * Silent turns (NO_REPLY), error replies and cut-off replies never speak:
 * TurnRunner only asks for a voice reply after a clean, non-silent reply.
 */

/** Spoken length cap in a private chat. */
export const DM_MAX_SPOKEN_SECONDS = 90;
/** Spoken length cap in a group: a voice reply there is for the one who spoke, not a broadcast. */
export const GROUP_MAX_SPOKEN_SECONDS = 30;

/** Rough speaking time of `text`: CJK about four characters a second, other scripts about fifteen. */
export function estimateSpokenSeconds(text: string): number {
  let seconds = 0;
  for (const ch of text) {
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(ch)) seconds += 0.25;
    else if (/\S/u.test(ch)) seconds += 1 / 15;
    else seconds += 1 / 30;
  }
  return seconds;
}

/** `text` cut to about `maxSeconds` of speech, at a sentence end when one is near. */
function cutToSeconds(text: string, maxSeconds: number): string {
  if (estimateSpokenSeconds(text) <= maxSeconds) return text;
  const chars = Array.from(text);
  let spoken = 0;
  let cut = chars.length;
  for (let i = 0; i < chars.length; i++) {
    spoken += estimateSpokenSeconds(chars[i]!);
    if (spoken > maxSeconds) { cut = i; break; }
  }
  const head = chars.slice(0, cut).join("");
  // The last sentence end in the second half of what fits.
  const ends = [...head.matchAll(/[.!?。！？…](?=\s|$)|[。！？]/gu)];
  const last = ends.at(-1);
  if (last?.index !== undefined && last.index >= head.length / 2) return head.slice(0, last.index + last[0].length).trim();
  return `${head.trimEnd()}…`;
}

/** What may stand before a fence or a table row: indentation, quote marks, a list marker. */
const BLOCK_PREFIX = String.raw`^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d+[.)])[ \t]+)?`;
/** A fence's opening line: three or more backticks or tildes, then at most an info string without that character. */
const FENCE = new RegExp(String.raw`${BLOCK_PREFIX}(?:\`{3,}[^\`\n]*|~{3,}[^~\n]*)$`, "m");
/** A whole fenced block: its opening (as FENCE), its lines, and its closing run (behind the same quote marks) or the text's end. */
const FENCED_BLOCK = new RegExp(String.raw`${BLOCK_PREFIX}(\`{3,}|~{3,})(?![^\n]*\1)[^\n]*\n[\s\S]*?(?:^[ \t]*(?:>[ \t]?)*[ \t]*\1[ \t]*$|(?![\s\S]))`, "gm");
/** A table's delimiter row (GFM requires one): `---|---`, `| :-- | --: |`, `| --- |`. */
const TABLE_DELIMITER = new RegExp(String.raw`${BLOCK_PREFIX}(?:\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?|\|[ \t]*:?-+:?[ \t]*\|)[ \t]*$`, "m");
/** Something a voice cannot give: a markdown link or image, a URL with or without its scheme, a host and port, an address. */
const ADDRESS = new RegExp([
  String.raw`\]\(`,
  String.raw`\b(?:https?|ftp|mailto):`,
  String.raw`\bwww\.\S`,
  String.raw`\blocalhost\b`,
  String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`,
  // A domain followed by a path or port (github.com/x/y, example.dev:8080).
  String.raw`\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?::\d+)?\/`,
  String.raw`\b[a-z0-9-]+\.[a-z]{2,}:\d+`,
  // An email address.
  String.raw`\b[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+\b`,
  // A bare domain on a common top-level domain (example.com).
  String.raw`\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|cn|edu|gov|xyz|info)\b`,
].join("|"), "i");

/** The part of a reply worth reading aloud (see the module header); null when nothing is. */
export function speakableText(response: string, maxSeconds = DM_MAX_SPOKEN_SECONDS): string | null {
  // Fenced code blocks (``` or ~~~), whole, also inside a quote or a list
  // (the same openings speaksWhole sees). Not a line that only looks like
  // one (`~~~yay~~~`: the run comes again on the line). First, so a table
  // inside a code block is not taken for one in the prose.
  let text = extractAttachments(response).cleanText.replace(FENCED_BLOCK, " ");
  const hasTable = TABLE_DELIMITER.test(text);
  text = text
    // Table rows, with or without outer pipes, when there is a table (a
    // delimiter row): a lone `|x|` is read.
    .replace(/^.*\|.*$/gm, (row) => (hasTable ? " " : row))
    // Images, then links: keep a link's label.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:[^()\s]|\([^)]*\))+\)/g, "$1")
    // Bare URLs and autolinks.
    .replace(/<?\bhttps?:\/\/[^\s>)]+>?/gi, " ")
    // Inline code keeps its text.
    .replace(/`([^`\n]+)`/g, "$1")
    // Headings, quotes, bullets and numbered list marks at a line's start.
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/gm, "")
    // Emphasis and strike marks.
    .replace(/(\*\*|__|~~|\*|_)(?=\S)([^\n]*?\S)\1/g, "$2")
    // Horizontal rules and leftover markdown punctuation runs.
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, " ");
  // Paragraphs read as pauses; everything else is one line.
  text = text.split(/\n{2,}/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return cutToSeconds(text, maxSeconds);
}

const CJK_LANGUAGES = new Set(["zh", "yue", "ja", "ko"]);

/** The locale to speak `text` in, given the configured voice language (see the module header). */
export function speechLocaleFor(text: string, configured: string): string {
  const language = configured.split(/[-_]/)[0]!.toLowerCase();
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (letters === 0) return configured;
  if (!CJK_LANGUAGES.has(language) && han / letters > 0.3) return "zh-CN";
  if ((language === "zh" || language === "yue") && han === 0) return "en-US";
  return configured;
}

/** A voice `say` offers. */
export interface SayVoice { name: string; locale: string }

/** `say -v '?'` lines: `Tingting            zh_CN    # 你好！…`, `Eddy (English (US)) en_US    # …`. */
export function parseSayVoices(output: string): SayVoice[] {
  const voices: SayVoice[] = [];
  for (const line of output.split("\n")) {
    const match = /^(.*\S)\s+([a-z]{2,3}_[A-Za-z0-9]+)\s+#/.exec(line);
    if (match) voices.push({ name: match[1]!, locale: match[2]! });
  }
  return voices;
}

/** The usual default voice of a locale, when installed. */
const PREFERRED_VOICES: Record<string, string[]> = {
  zh_CN: ["Tingting", "Lilian"], zh_TW: ["Meijia"], zh_HK: ["Sinji"], yue_CN: ["Sinji"],
  en_US: ["Samantha", "Ava", "Alex"], en_GB: ["Daniel", "Kate"], en_AU: ["Karen"], en_IN: ["Rishi"], en_IE: ["Moira"], en_ZA: ["Tessa"],
  ja_JP: ["Kyoko", "Otoya"], ko_KR: ["Yuna"], fr_FR: ["Thomas", "Amelie"], fr_CA: ["Amelie"], de_DE: ["Anna"],
  es_ES: ["Monica"], es_MX: ["Paulina"], it_IT: ["Alice"], pt_BR: ["Luciana"], pt_PT: ["Joana"], hi_IN: ["Lekha"],
};
/** Novelty voices, never picked. */
const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Wobble|Fred|Good News|Jester|Junior|Organ|Superstar|Ralph|Trinoids|Whisper|Zarvox|Grandma|Grandpa|Rocko)\b/;

/** The `say` voice for `locale` (BCP-47), or undefined for the system default. */
export function pickSayVoice(locale: string, voices: readonly SayVoice[]): string | undefined {
  const [language, region] = locale.split(/[-_]/);
  const key = `${language!.toLowerCase()}_${(region ?? "").toUpperCase()}`;
  const keys = language!.toLowerCase() === "yue" ? [key, "zh_HK"] : [key];
  for (const k of keys) {
    const exact = voices.filter((v) => v.locale === k && !NOVELTY.test(v.name));
    const preferred = PREFERRED_VOICES[k]?.map((name) => exact.find((v) => v.name === name || v.name.startsWith(`${name} (`))).find(Boolean);
    if (preferred) return preferred.name;
    if (exact[0]) return exact[0].name;
  }
  const sameLanguage = voices.find((v) => v.locale.split("_")[0] === language!.toLowerCase() && !NOVELTY.test(v.name));
  return sameLanguage?.name;
}

/** Makes spoken audio files. */
export interface VoiceSynthesizer {
  /** An M4A (AAC) file speaking `text` in `locale`; null when it could not be made (logged). */
  synthesize(text: string, locale: string): Promise<string | null>;
  /** An Ogg/Opus copy of `m4aPath` (Telegram voice messages); null without ffmpeg or on failure. */
  toOggOpus(m4aPath: string): Promise<string | null>;
  /** Whether it can make speech here at all (`say` is macOS only). Unset: yes. */
  available?(): boolean;
}

const SAY_TIMEOUT_MS = 60_000;
const CONVERT_TIMEOUT_MS = 30_000;
/** Voice replies older than this are swept from the reply directory. */
const KEEP_MS = 60 * 60_000;
/** How often the reply folder is swept while Tomo runs. */
const SWEEP_EVERY_MS = 15 * 60_000;

export interface SayVoiceSynthesizerOptions {
  /** Where voice replies are written (`<tomoHome>/data/voice-replies`). */
  dir: string;
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  ffmpeg?: string | null;
  now?: () => number;
}

/**
 * `say` → AIFF → `afconvert` → M4A. Files are kept for an hour (Messages
 * may read an attachment after the send call returns), then swept.
 */
export class SayVoiceSynthesizer implements VoiceSynthesizer {
  private readonly exec: ExecFn;
  private readonly platform: NodeJS.Platform;
  private readonly ffmpeg: string | null;
  private readonly now: () => number;
  private voices: Promise<SayVoice[]> | null = null;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly options: SayVoiceSynthesizerOptions) {
    this.exec = options.exec ?? execWithTimeout;
    this.platform = options.platform ?? process.platform;
    this.ffmpeg = options.ffmpeg === undefined ? findFfmpeg() : options.ffmpeg;
    this.now = options.now ?? Date.now;
  }

  private listVoices(): Promise<SayVoice[]> {
    this.voices ??= this.exec("/usr/bin/say", ["-v", "?"], 15_000).then((result) => {
      const voices = result.code === 0 ? parseSayVoices(result.stdout) : [];
      if (voices.length === 0) this.voices = null;
      return voices;
    });
    return this.voices;
  }

  available(): boolean {
    return this.platform === "darwin";
  }

  async synthesize(text: string, locale: string): Promise<string | null> {
    if (this.platform !== "darwin") return null;
    await this.sweep();
    const id = `tomo-voice-${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const textPath = join(this.options.dir, `${id}.txt`);
    const aiff = join(this.options.dir, `${id}.aiff`);
    const m4a = join(this.options.dir, `${id}.m4a`);
    try {
      await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
      // From a file (-f), never argv: a reply that starts with "-" is not an option.
      await writeFile(textPath, text, { mode: 0o600 });
      const voice = pickSayVoice(locale, await this.listVoices());
      const said = await this.exec("/usr/bin/say", [...(voice ? ["-v", voice] : []), "-o", aiff, "-f", textPath], SAY_TIMEOUT_MS);
      if (said.code !== 0) {
        log.warn({ code: said.code, timedOut: said.timedOut, stderr: said.stderr.slice(0, 500), voice, locale }, "Voice reply not made: say failed");
        return null;
      }
      const converted = await this.exec("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", "-b", "64000", aiff, m4a], CONVERT_TIMEOUT_MS);
      if (converted.code !== 0) {
        log.warn({ code: converted.code, stderr: converted.stderr.slice(0, 500) }, "Voice reply not made: afconvert failed");
        await rm(m4a, { force: true }).catch(() => undefined);
        return null;
      }
      return m4a;
    } catch (err) {
      log.warn({ err }, "Voice reply not made");
      await rm(m4a, { force: true }).catch(() => undefined);
      return null;
    } finally {
      await rm(textPath, { force: true }).catch(() => undefined);
      await rm(aiff, { force: true }).catch(() => undefined);
    }
  }

  async toOggOpus(m4aPath: string): Promise<string | null> {
    if (!this.ffmpeg) return null;
    const ogg = m4aPath.replace(/\.m4a$/, "") + ".ogg";
    const result = await this.exec(this.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-i", m4aPath, "-c:a", "libopus", "-b:a", "32k", "-ac", "1", ogg], CONVERT_TIMEOUT_MS);
    if (result.code !== 0) {
      log.warn({ code: result.code, stderr: result.stderr.slice(0, 500) }, "Could not make an Ogg/Opus voice reply; sending M4A");
      await rm(ogg, { force: true }).catch(() => undefined);
      return null;
    }
    return ogg;
  }

  /**
   * Clear what an earlier run left (now) and keep clearing every SWEEP_EVERY_MS,
   * so the last reply's audio does not stay for good when no other voice
   * message comes. The timer does not hold the process open.
   */
  startSweeping(): void {
    if (this.sweeper) return;
    void this.sweep();
    this.sweeper = setInterval(() => { void this.sweep(); }, SWEEP_EVERY_MS);
    this.sweeper.unref?.();
  }

  stopSweeping(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Remove the files older than an hour: sent replies (a channel may still read one for a while) and leftovers of a failed one. */
  async sweep(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.options.dir);
    } catch {
      return;
    }
    const cutoff = this.now() - KEEP_MS;
    for (const name of names) {
      const path = join(this.options.dir, name);
      try {
        if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
      } catch { /* gone already */ }
    }
  }
}

/** Where a voice reply goes: a channel that can send one, and the chat. */
export interface VoiceReplyTarget {
  channel: { name: string; sendVoice?(chatId: string, audioPath: string, options?: SendVoiceOptions): Promise<void> };
  chatId: string;
  isGroup: boolean;
}

/**
 * How long a reply block waits for its voice to be made before it goes out
 * as text instead: well inside the block's own delivery budget.
 */
export const VOICE_BLOCK_SYNTH_TIMEOUT_MS = 20_000;

/**
 * `synthTimeoutMs`: give up on the voice (null) when it is not made in time
 * (the synthesis and any Ogg/Opus copy); the audio made later is deleted,
 * never sent. `shouldSend`: whether it is still wanted, asked while it is
 * made and right before the upload; false sends nothing (null).
 */
export interface VoiceReplyOptions { synthTimeoutMs?: number; shouldSend?: () => boolean }

/**
 * Speak `response` into `target` (see the module header). Never throws; the
 * audio file sent, or null when none went out. `aloneIn`: whether a voice
 * reply in `target` takes the place of the text (unset: never).
 */
export type VoiceReplier = ((target: VoiceReplyTarget, response: string, options?: VoiceReplyOptions) => Promise<string | null>) & {
  aloneIn?(target: VoiceReplyTarget): boolean;
  /** Whether a reply to a voice message is spoken in a group (`isGroup`) or a private chat (unset: never). */
  speaksIn?(isGroup: boolean): boolean;
};

/** The prompt note on a turn whose reply will be spoken (see the module header). */
export function voiceReplyNote(): string {
  return formatTomoEvent(
    "voice-reply",
    "This message was spoken, and your reply will be read aloud as a voice message. Write it the way you would say it: short, conversational, plain sentences, no markdown, headings, lists, links or code. If you need to give something that cannot be read aloud (a link, code, a table, a long list, a file), send it as text with send_message to this chat, which is not read aloud, and mention it in your spoken reply (for example, that you sent the link as text).",
  );
}

/**
 * Whether a voice message saying `response` says all of it: no attachment,
 * code block, table, image or address (a link, bare or `[label](url)`, a
 * domain, a host), also inside a quote or a list, something to say, and
 * nothing cut at `maxSeconds`.
 */
export function speaksWhole(response: string, maxSeconds = DM_MAX_SPOKEN_SECONDS): boolean {
  const { mediaPaths, stickerIds } = extractAttachments(response);
  if (mediaPaths.length > 0 || stickerIds.length > 0) return false;
  if (FENCE.test(response) || TABLE_DELIMITER.test(response) || ADDRESS.test(response)) return false;
  const spoken = speakableText(response, Number.POSITIVE_INFINITY);
  return spoken !== null && estimateSpokenSeconds(spoken) <= maxSeconds;
}

/** Whether a voice reply may go into a group (`isGroup`) or a private chat, under `voice`. */
export function voiceReplyAllowed(voice: { reply: boolean; replyInGroups: boolean }, isGroup: boolean): boolean {
  return isGroup ? voice.replyInGroups : voice.reply;
}

/** What the replier reads at each reply: the live config's `voice` section. */
export interface VoiceReplySettings { language: string; reply: boolean; replyInGroups: boolean; replyTextToo?: boolean }

/**
 * Whether a voice reply in `target` goes out alone, without the text: a
 * private chat on a channel that can send one, voice replies on there, and
 * `voice.replyTextToo` off. Never in a group or on the web (the web and app
 * show the text and the audio together).
 */
export function voiceReplyAlone(voice: VoiceReplySettings, target: VoiceReplyTarget): boolean {
  return !target.isGroup && target.channel.name !== "web" && typeof target.channel.sendVoice === "function"
    && voiceReplyAllowed(voice, false) && !voice.replyTextToo;
}

/**
 * `making`'s result, or null when it is not there within `ms` or
 * `shouldSend` turns false first (checked every {@link GIVE_UP_POLL_MS}, so a
 * reply given up on does not wait out the cap). A file it makes later is
 * deleted.
 */
async function withinTime(making: Promise<string | null>, ms: number, shouldSend: () => boolean = () => true): Promise<string | null> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const timeout = new Promise<null>((resolve) => {
    const giveUp = (): void => { late = true; resolve(null); };
    timer = setTimeout(giveUp, Math.max(0, ms));
    timer.unref?.();
    poll = setInterval(() => { if (!shouldSend()) giveUp(); }, GIVE_UP_POLL_MS);
    poll.unref?.();
  });
  void making.then((path) => {
    if (late && path) void rm(path, { force: true }).catch(() => undefined);
  }, () => undefined);
  try {
    const result = await Promise.race([making, timeout]);
    if (result === null && late) log.warn({ ms }, "Voice reply not made in time or no longer wanted");
    return result;
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

/** How often a voice reply being made asks whether it is still wanted. */
const GIVE_UP_POLL_MS = 250;

export function createVoiceReplier(synth: VoiceSynthesizer, settings: () => VoiceReplySettings): VoiceReplier {
  const replier: VoiceReplier = async (target, response, options) => {
    const voice = settings();
    if (!voiceReplyAllowed(voice, target.isGroup) || !target.channel.sendVoice) return null;
    const text = speakableText(response, target.isGroup ? GROUP_MAX_SPOKEN_SECONDS : DM_MAX_SPOKEN_SECONDS);
    if (!text) return null;
    const locale = speechLocaleFor(text, voice.language);
    const started = Date.now();
    const making = synth.synthesize(text, locale).catch((err: unknown) => {
      log.warn({ err }, "Voice reply not made");
      return null;
    });
    // The cap covers the whole making: the synthesis and, for a channel that
    // wants it, the Ogg/Opus copy (past the cap the M4A goes as it is).
    const deadline = options?.synthTimeoutMs === undefined ? undefined : started + options.synthTimeoutMs;
    const shouldSend = options?.shouldSend ?? (() => true);
    const audio = deadline === undefined ? await making : await withinTime(making, deadline - Date.now(), shouldSend);
    if (!audio) return null;
    // Given up on while it was made (the block's budget, the turn's end): not sent.
    if (!shouldSend()) {
      await rm(audio, { force: true }).catch(() => undefined);
      log.info({ channel: target.channel.name }, "Voice reply no longer wanted; not sent");
      return null;
    }
    // The Ogg/Opus copy the channel asked for, if one was made: deleted with
    // the M4A when the reply is given up on before its upload.
    let ogg: string | null = null;
    const toOggOpus = async (path: string): Promise<string | null> => {
      ogg = deadline === undefined ? await synth.toOggOpus(path) : await withinTime(synth.toOggOpus(path), deadline - Date.now(), shouldSend);
      return ogg;
    };
    try {
      await target.channel.sendVoice(target.chatId, audio, { toOggOpus, ...(options?.shouldSend ? { shouldSend: options.shouldSend } : {}) });
      log.info({ channel: target.channel.name, locale, chars: text.length, ms: Date.now() - started }, "Sent voice reply");
      return audio;
    } catch (err) {
      if (err instanceof VoiceNotWantedError) {
        for (const path of [audio, ogg]) if (path) await rm(path, { force: true }).catch(() => undefined);
        log.info({ channel: target.channel.name }, "Voice reply no longer wanted; not sent");
        return null;
      }
      log.warn({ err, channel: target.channel.name }, "Voice reply could not be sent");
      return null;
    }
  };
  // Where no speech can be made (not macOS), there is no voice reply: no
  // block waits for one, and the model is not told one is coming.
  const available = (): boolean => synth.available?.() ?? true;
  replier.aloneIn = (target) => available() && voiceReplyAlone(settings(), target);
  replier.speaksIn = (isGroup) => available() && voiceReplyAllowed(settings(), isGroup);
  return replier;
}
