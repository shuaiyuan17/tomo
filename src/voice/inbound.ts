import { log } from "../logger.js";
import { neutralizeMarkerDelimiters } from "../channels/text-utils.js";
import { OPENS } from "../sessions/leading-markers.js";
import type { SpeechEngine } from "./speech.js";

/**
 * Inbound voice messages, transcribed on this Mac, as one bracketed harness
 * line after the file notice. The text is the sender's, so it is neutralised
 * like any sender text in a marker. A failure adds no marker (logged); a
 * voice message is never held back for its transcript.
 */

/** A recognized voice message. */
export interface VoiceTranscript {
  text: string;
  /** The locale the recognizer actually used (BCP-47). */
  locale: string;
}

/** Transcribe one saved audio file; null when it could not be (already logged). */
export type VoiceTranscriber = (audioPath: string, options?: { signal?: AbortSignal }) => Promise<VoiceTranscript | null>;

/** Longest transcript put in a message (code points). About an hour of speech. */
const MAX_TRANSCRIPT_CHARS = 20_000;

const AUDIO_EXTENSIONS = new Set(["caf", "m4a", "mp3", "wav", "aac", "aif", "aiff", "ogg", "oga", "opus", "amr", "flac", "3gp", "webm"]);

/** Is this attachment audio we should try to transcribe? MIME first, the file's extension as a fallback. */
export function isAudioAttachment(mimeType: string | undefined, filename?: string): boolean {
  const mime = (mimeType ?? "").trim().toLowerCase();
  if (mime.startsWith("audio/")) return true;
  if (mime && mime !== "application/octet-stream") return false;
  const ext = filename?.toLowerCase().split(".").pop();
  return ext !== undefined && AUDIO_EXTENSIONS.has(ext);
}

/** The marker for one transcript (see the module header). */
export function formatVoiceTranscriptMarker(transcript: VoiceTranscript): string {
  const locale = neutralizeMarkerDelimiters(transcript.locale).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "unknown";
  const points = Array.from(neutralizeMarkerDelimiters(transcript.text).replace(/\s+/g, " ").trim());
  const text = points.length > MAX_TRANSCRIPT_CHARS ? `${points.slice(0, MAX_TRANSCRIPT_CHARS).join("")}…` : points.join("");
  if (!text) return `${OPENS.voice} (${locale}): no speech recognized]`;
  return `${OPENS.voice} (${locale}, may contain recognition errors): "${text}"]`;
}

/**
 * The iMessage watch is one FIFO, so this bounds the stall a voice message
 * causes; a slow first-use build carries on in the background. Shutdown
 * aborts via `signal`.
 */
const VOICE_MESSAGE_BUDGET_MS = 45_000;
/** Well inside the browser's 20 s send timeout. */
export const WEB_VOICE_MESSAGE_BUDGET_MS = 12_000;
/** Audio files transcribed per message; any more keep their file notice only. */
const MAX_TRANSCRIBED_PER_MESSAGE = 3;

/** A file a channel can offer for transcription: kept (`savedPath`) or only readable where it is (`localPath`). */
export interface TranscribableFile { savedPath?: string; localPath?: string; mimeType?: string; filename?: string }

/** Failures and files past the budget add nothing. Never throws. */
export async function voiceTranscriptMarkers(
  files: ReadonlyArray<TranscribableFile>,
  transcribe: VoiceTranscriber | undefined,
  options: { budgetMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  if (!transcribe) return "";
  const deadline = Date.now() + (options.budgetMs ?? VOICE_MESSAGE_BUDGET_MS);
  const audio = files
    .map((file) => ({ path: file.savedPath ?? file.localPath, file }))
    .filter((entry): entry is { path: string; file: TranscribableFile } => Boolean(entry.path) && isAudioAttachment(entry.file.mimeType, entry.file.filename ?? entry.path));
  const markers: string[] = [];
  for (const [index, { path }] of audio.entries()) {
    const remaining = deadline - Date.now();
    if (index >= MAX_TRANSCRIBED_PER_MESSAGE || remaining <= 0 || options.signal?.aborted) {
      log.warn({ path, skipped: audio.length - index }, "Voice transcription budget for this message spent; delivering the audio file's path only");
      break;
    }
    // One signal for this file: its share of the budget, or the channel closing.
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining);
    const stopped = new Promise<"stopped">((resolve) => {
      if (signal.aborted) resolve("stopped");
      else signal.addEventListener("abort", () => resolve("stopped"), { once: true });
    });
    const transcript = await Promise.race([
      transcribe(path, { signal }).catch((err: unknown) => {
        log.warn({ err, path }, "Voice transcription threw; delivering the audio file's path only");
        return null;
      }),
      stopped,
    ]);
    if (transcript === "stopped") {
      log.warn({ path, shutdown: options.signal?.aborted === true }, "Voice transcription cut short (budget spent or channel closing); delivering the audio file's path only");
      break;
    }
    if (transcript) markers.push(formatVoiceTranscriptMarker(transcript));
  }
  return markers.join(" ");
}

/** Engine calls running at once (each is a helper process); more wait their turn. */
const MAX_CONCURRENT_TRANSCRIPTIONS = 2;

/** At most MAX_CONCURRENT_TRANSCRIPTIONS; an abort leaves the queue or kills the running helper. */
export function createVoiceTranscriber(engine: SpeechEngine, language: () => string): VoiceTranscriber {
  let running = 0;
  const waiting: Array<() => void> = [];
  const next = () => { running--; waiting.shift()?.(); };
  /** Wait for a free slot; false when `signal` aborted first. */
  const slot = (signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(false);
    if (running < MAX_CONCURRENT_TRANSCRIPTIONS) { running++; return Promise.resolve(true); }
    return new Promise<boolean>((resolve) => {
      const take = () => { signal?.removeEventListener("abort", leave); running++; resolve(true); };
      const leave = () => {
        const at = waiting.indexOf(take);
        if (at >= 0) waiting.splice(at, 1);
        resolve(false);
      };
      waiting.push(take);
      signal?.addEventListener("abort", leave, { once: true });
    });
  };
  return async (audioPath, options) => {
    if (!await slot(options?.signal)) return null;
    const locale = language();
    const started = Date.now();
    let outcome;
    try {
      outcome = await engine.transcribe(audioPath, locale, options?.signal);
    } finally {
      next();
    }
    if (!outcome.ok) {
      log.warn({ path: audioPath, locale, reason: outcome.reason, detail: outcome.detail },
        "Voice message not transcribed; delivering the audio file's path only");
      return null;
    }
    log.info({ path: audioPath, locale: outcome.locale, chars: outcome.text.length, ms: Date.now() - started }, "Transcribed voice message");
    return { text: outcome.text, locale: outcome.locale };
  };
}
