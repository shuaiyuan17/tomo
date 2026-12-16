import { existsSync } from "node:fs";
import { join } from "node:path";

/** First ffmpeg found in the usual places, or null. */
export function findFfmpeg(): string | null {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir && existsSync(join(dir, "ffmpeg"))) return join(dir, "ffmpeg");
  }
  return null;
}
