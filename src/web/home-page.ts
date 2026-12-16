import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { MAX_BUFFER_BYTES } from "./protocol.js";

/**
 * The embedded room page (`web/vite.embed.config.ts`): the home's renderer in
 * one file, for an app that shows the room in a web view and reads the
 * server itself (docs/web-ui.md, "Home in an app").
 */
export const HOME_PAGE_FILE = "home-page.html";
/** As served, only ever bytes: the app shows the page under its own rules, a browser runs nothing of it. */
export const HOME_PAGE_CSP = "sandbox; default-src 'none'";

/** `version`: the SHA-256 (hex) of the page, what bootstrap says as `capabilities.homePage`. */
export interface HomePage { bytes: Buffer; version: string; stamp: string }

export class HomePageFile {
  private kept: HomePage | undefined;
  constructor(private readonly assetsDir: string) {}

  /** The page as it is on disk now; undefined when this build has none (then no app offers the room). */
  async read(): Promise<HomePage | undefined> {
    try {
      const file = await open(join(await realpath(this.assetsDir), HOME_PAGE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_BUFFER_BYTES) return undefined;
        const stamp = `${stat.size}:${stat.mtimeMs}`;
        if (this.kept?.stamp !== stamp) {
          const bytes = await file.readFile();
          this.kept = { bytes, version: createHash("sha256").update(bytes).digest("hex"), stamp };
        }
        return this.kept;
      } finally { await file.close(); }
    } catch { return undefined; }
  }
}
