import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { findExifOrientation } from "../channels/imageStore.js";
import { sniffImageType } from "./image-type.js";

type Edge = 560 | 840;
type Raster = "mjpeg" | "png";
type Resize = (bytes: Buffer, codec: Raster, edge: Edge) => Promise<Buffer | undefined>;

/** An optional local encoder. No path, font, metadata or command from a message
 * enters argv: one forced raster codec, pipe only, one frame, no files. */
function localResize(): Resize | undefined {
  const binary = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync);
  if (!binary) return;
  return (bytes, codec, edge) => new Promise((resolve) => {
    const child = execFile(binary, ["-nostdin", "-loglevel", "error", "-max_alloc", "67108864",
      "-protocol_whitelist", "pipe", "-threads", "1", "-max_pixels", "25000000",
      "-f", "image2pipe", "-c:v", codec, "-i", "pipe:0", "-map_metadata", "-1",
      "-filter_threads", "1", "-vf", `scale=w='min(iw,${edge})':h='min(ih,${edge})':force_original_aspect_ratio=decrease`,
      "-frames:v", "1", "-threads", "1", "-c:v", codec, ...(codec === "mjpeg" ? ["-q:v", "4"] : []),
      "-f", "image2pipe", "pipe:1"],
    { encoding: "buffer", timeout: 3_000, killSignal: "SIGKILL", maxBuffer: 3 * 1024 * 1024 },
    (error, output) => resolve(error ? undefined : output));
    // An invalid or unsupported image may close the reader early.
    child.stdin?.on("error", () => {}).end(bytes);
  });
}

/**
 * Per HTTP service, after all the original image's access checks. No disk or
 * cross-request cache. Limit simultaneous decodes and queued bytes; leave at
 * least two of eight request slots free for the rest of the UI. Unsupported,
 * animated, rotated, overloaded or unprofitable images keep the original.
 */
export class ImagePreviews {
  private active = 0;
  private retained = 0;
  private waiting: Array<() => void> = [];

  constructor(private readonly resize: Resize | undefined = localResize()) {}

  async bytes(file: { type: string; bytes: Buffer }, requested: string | null): Promise<Buffer> {
    const { type, bytes } = file;
    if (!this.resize || (requested !== "560" && requested !== "840") || bytes.length < 64 * 1024
      || this.waiting.length >= 4 || this.retained + bytes.length > 32 * 1024 * 1024) return bytes;
    if ((type !== "image/jpeg" && type !== "image/png") || sniffImageType(bytes) !== type) return bytes;
    // Let the browser handle orientation, animation and non-raster fallbacks.
    if (type === "image/png" ? bytes.includes("acTL") || bytes.includes("eXIf")
      : (findExifOrientation(bytes)?.orientation ?? 1) !== 1) return bytes;
    this.retained += bytes.length;
    if (this.active < 2) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      const smaller = await this.resize(bytes, type === "image/jpeg" ? "mjpeg" : "png", requested === "560" ? 560 : 840);
      return smaller && smaller.length < bytes.length && sniffImageType(smaller) === type ? smaller : bytes;
    } catch { return bytes; }
    finally {
      this.retained -= bytes.length;
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    }
  }
}
