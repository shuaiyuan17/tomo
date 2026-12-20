import { z } from "zod";
import { block, boolLike, validated } from "./validate.js";

/**
 * `language`: BCP-47, for Apple's transcriber (default en-US). `reply`: a
 * spoken reply in a private chat (default true); `replyTextToo`: the text as
 * well (default false); `replyInGroups`: spoken after the text in groups
 * (default false). Read at each use.
 */
export interface VoiceConfig { language: string; reply: boolean; replyInGroups: boolean; replyTextToo: boolean }

/** The voice language when none is set. */
const DEFAULT_VOICE_LANGUAGE = "en-US";

/** A BCP-47 tag as SpeechTranscriber names its locales (`en-US`, `zh-CN`, `yue-CN`). */
export const voiceLanguageSchema = z.string().trim().regex(/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/).max(35)
  .transform((tag) => tag.replace(/_/g, "-"));

export function parseVoiceConfig(raw: unknown): VoiceConfig {
  const entry = block("voice", raw);
  return {
    language: validated("voice.language", voiceLanguageSchema, entry.language, DEFAULT_VOICE_LANGUAGE) as string,
    reply: validated("voice.reply", boolLike, entry.reply, true) as boolean,
    replyInGroups: validated("voice.replyInGroups", boolLike, entry.replyInGroups, false) as boolean,
    replyTextToo: validated("voice.replyTextToo", boolLike, entry.replyTextToo, false) as boolean,
  };
}
