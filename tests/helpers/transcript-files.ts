import { closeSync, openSync } from "node:fs";
import { readSinceOffsetFromFd, readWholeFileFromFd } from "../../src/lcm/transcript-io.js";

/** `readWholeFileFromFd` on a path. */
export function readWholeFile(path: string): ReturnType<typeof readWholeFileFromFd> {
  const fd = openSync(path, "r");
  try {
    return readWholeFileFromFd(fd);
  } finally {
    closeSync(fd);
  }
}

/** `readSinceOffsetFromFd` on a path. */
export function readSinceOffset(path: string, offset: number): ReturnType<typeof readSinceOffsetFromFd> {
  const fd = openSync(path, "r");
  try {
    return readSinceOffsetFromFd(fd, offset);
  } finally {
    closeSync(fd);
  }
}
