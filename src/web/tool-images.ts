import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { inheritedEnv } from "../child-env.js";
import { diskPressure } from "../disk-guard.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { IMAGE_HEAD_BYTES, imageSize, sniffImageType } from "./image-type.js";
import { OutgoingMediaStore } from "./outgoing-media.js";

/**
 * The pictures tools returned (Read on an image, a screenshot), kept as they
 * were when the result arrived, for the chat to show under the call. Taken
 * from the result itself and never from the path it names: that file may have
 * been overwritten since, and a read by path would open any file to the page.
 * A copy, because pruning takes them out of the transcript.
 *
 * Kept as what Tomo sends is (outgoing-media.ts: random ids, one conversation's
 * own, 0600), under `data/`, which no group can read: the owner's private
 * pictures are among them. The whole picture is filed at once, so its row has
 * it from the first look, then a smaller copy takes its place.
 */
export const toolImagesDir = (tomoHome: string): string => join(tomoHome, "data", "web", "tool-images");

/** A picture a tool returned, kept as it was then: `GET /sessions/:id/tool-images/<id>`. Its size as shown (the file may be a smaller copy of the same shape). */
export interface ToolPicture { id: string; width: number; height: number }

const RETENTION = { maxAgeMs: 30 * 24 * 60 * 60 * 1000, maxBytes: 200 * 1024 * 1024, pruneEveryMs: 60 * 60 * 1000 };
/** Pictures kept of one result. */
const MAX_PER_RESULT = 8;
/** One this small is kept as it came. */
const SMALL_BYTES = 200 * 1024;
/** The smaller copy's long side: enough to read a screenshot in the viewer. */
const COPY_PX = 1600;
const COPY_QUALITY = 70;
const SIPS_TIMEOUT_MS = 30_000;

const execFileP = promisify(execFile);
const nameOf = (n: number) => `image:${n}`;

/** The pictures in a tool result's content, decoded. */
function* pictures(content: unknown): Generator<{ bytes: Buffer; width: number; height: number }> {
  if (!Array.isArray(content)) return;
  for (const part of content as unknown[]) {
    if (!isRecord(part) || part.type !== "image" || !isRecord(part.source) || typeof part.source.data !== "string") continue;
    const bytes = Buffer.from(part.source.data, "base64");
    // By its bytes, whatever the result calls it. HEIC is not drawn by most browsers.
    const type = sniffImageType(bytes.subarray(0, 16));
    const size = type && type !== "image/heic" ? imageSize(bytes.subarray(0, IMAGE_HEAD_BYTES)) : undefined;
    if (size) yield { bytes, ...size };
  }
}

export class ToolImages {
  private readonly store: OutgoingMediaStore;
  /** One smaller copy is made at a time. */
  private shrinking: Promise<void> = Promise.resolve();

  constructor(dir: string | undefined, retention: typeof RETENTION = RETENTION) {
    this.store = new OutgoingMediaStore(dir, { retention });
  }

  /** Never throws: a picture that could not be kept is only not shown. */
  file(sessionKey: string, toolUseId: string, content: unknown): void {
    try {
      let n = 0;
      for (const { bytes, width, height } of pictures(content)) {
        if (n >= MAX_PER_RESULT || diskPressure() === "critical") return;
        const filed = this.store.filePicture(sessionKey, toolUseId, nameOf(n), bytes, { width, height });
        if (!filed) continue;
        n++;
        if (bytes.length > SMALL_BYTES) this.shrinking = this.shrinking.then(() => shrink(filed.path, bytes.length, Math.max(width, height)));
      }
    } catch (err) { log.warn({ err, sessionKey }, "Could not keep a tool's picture for the web view"); }
  }

  /** What is kept of a call's pictures, in the result's order. */
  of(sessionKey: string, toolUseId: string): ToolPicture[] {
    const found: ToolPicture[] = [];
    for (let n = 0; n < MAX_PER_RESULT; n++) {
      const filed = this.store.lookup(sessionKey, [toolUseId], nameOf(n));
      if (filed?.width === undefined || filed.height === undefined) break;
      found.push({ id: filed.id, width: filed.width, height: filed.height });
    }
    return found;
  }

  /** Only `sessionKey`'s own. */
  read(sessionKey: string, id: string): { type: string; bytes: Buffer } | undefined { return this.store.read(sessionKey, id); }

  /** The smaller copies asked for so far are made. */
  settled(): Promise<void> { return this.shrinking; }
}

/** Puts a smaller JPEG in the picture's place (`sips`, on macOS). Without one, or where it would not be smaller, the picture stays as it came. */
async function shrink(path: string, size: number, longSide: number): Promise<void> {
  if (process.platform !== "darwin") return;
  // Named as the store names its files, so its prune takes one a crash left behind.
  const copy = join(dirname(path), `${randomBytes(16).toString("hex")}.tmp`);
  try {
    await execFileP("sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(COPY_QUALITY), ...(longSide > COPY_PX ? ["-Z", String(COPY_PX)] : []), path, "--out", copy],
      { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", env: inheritedEnv() });
    await chmod(copy, 0o600);
    if ((await stat(copy)).size < size) { await rename(copy, path); return; }
  } catch (err) { log.warn({ err }, "Could not make a smaller copy of a tool's picture; kept as it came"); }
  await unlink(copy).catch(() => undefined);
}
