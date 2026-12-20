import { z } from "zod";
import { block, boolLike, validated } from "./validate.js";

/**
 * Voice messages (src/voice/). `language`: the BCP-47 locale inbound voice
 * messages are transcribed in (Apple SpeechTranscriber, on this Mac).
 * Default `en-US`. `reply`: in a private chat, answer a voice message with
 * a spoken reply (default true). `replyTextToo`: there, send the text as
 * well (default false: the voice alone, unless it cannot carry the reply;
 * src/voice/reply.ts). `replyInGroups`: a spoken reply after the text in a
 * group (default false: there the spoken copy reads as saying everything
 * twice). Read at each use (the parsed config, not the file).
 */
export interface VoiceConfig { language: string; reply: boolean; replyInGroups: boolean; replyTextToo: boolean }

/** The voice language when none is set. */
export const DEFAULT_VOICE_LANGUAGE = "en-US";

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
