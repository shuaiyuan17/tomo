import { log } from "../logger.js";
import { neutralizeMarkerDelimiters } from "../channels/text-utils.js";
import type { SpeechEngine } from "./speech.js";

/**
 * INBOUND VOICE MESSAGES: transcribed on this Mac, the text handed to the
 * model beside the audio file's own notice.
 *
 * The model sees, for an iMessage voice note:
 *
 *   [Sent a file: Audio_Message.caf (audio/x-caf, 95.8 KB) saved to /…/Audio_Message.caf. Contents not attached …]
 *   [Voice message, transcribed on-device (zh-CN, may contain recognition errors): "我来试试给你发一段语音"]
 *
 * One bracketed line of the harness's own, so it never reads as words the
 * sender typed: whatever they typed (a caption) follows the markers as it
 * always has. The recognized text is the sender's, so it goes through
 * `neutralizeMarkerDelimiters` like any sender text inside a marker: it can
 * not close the bracket or start a line of its own.
 *
 * A failure (no helper on this machine, the language's model not downloaded
 * in time, a format Core Audio cannot open, a timeout) yields no marker at
 * all: the message keeps the file notice it always had, and the failure is
 * logged. A voice message is never held back or dropped for its transcript.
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
export const MAX_TRANSCRIPT_CHARS = 20_000;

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
  if (!text) return `[Voice message, transcribed on-device (${locale}): no speech recognized]`;
  return `[Voice message, transcribed on-device (${locale}, may contain recognition errors): "${text}"]`;
}

/**
 * The most a message waits for its transcripts, all of them together. The
 * iMessage watch is one FIFO: while a row waits here, no later row in any
 * chat is dispatched, so this bounds the stall a voice message can cause (a
 * first-use helper build or model download that runs past it carries on in
 * the background, and the next voice message gets its transcript). Shutdown
 * does not wait for it: a channel aborts its transcriptions when ingestion
 * closes (`signal`), and the message goes on with its file notice only.
 */
export const VOICE_MESSAGE_BUDGET_MS = 45_000;
/**
 * The web's budget: the browser's send waits on the daemon for at most
 * 20 seconds (`rpcTimeoutMs("message")`), and the message must be handed off
 * well inside that.
 */
export const WEB_VOICE_MESSAGE_BUDGET_MS = 12_000;
/** Audio files transcribed per message; any more keep their file notice only. */
export const MAX_TRANSCRIBED_PER_MESSAGE = 3;

/** A file a channel can offer for transcription: kept (`savedPath`) or only readable where it is (`localPath`). */
export interface TranscribableFile { savedPath?: string; localPath?: string; mimeType?: string; filename?: string }

/**
 * Markers for the transcribable files among `files`, in order, within the
 * budget (default {@link VOICE_MESSAGE_BUDGET_MS}) and until `signal` aborts.
 * Files that are not audio, have no readable copy, fail, or run past the
 * budget contribute nothing. Never throws.
 */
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

/**
 * A transcriber over `engine`, in whatever language `language()` names at the
 * time. At most {@link MAX_CONCURRENT_TRANSCRIPTIONS} run at once; a call whose
 * signal aborts while it waits for its turn leaves the queue and never runs
 * (one already running is stopped too: its helper is killed and its slot freed).
 */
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
