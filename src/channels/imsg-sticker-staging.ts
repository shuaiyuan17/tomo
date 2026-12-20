import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Names the cause of imsg's sticker staging refusal. imsg copies the sticker
 * into `~/Library/Messages/Attachments/imsg/stickers/<uuid>/`, and the dylib in
 * Messages re-opens it walking from `$HOME`: every component a real directory
 * (no symlinks), owned by the user, not world-writable. Its errors name
 * nothing, so this repeats the walk from the daemon side and names the
 * offending component and its remedy.
 *
 * A clean walk does not mean the send will work: imsg ≤0.13.4 refused every
 * sticker (the sandbox denied `$HOME`). On a current imsg, a clean walk plus a
 * refusal has no known cause, and the verdict says so.
 */

/** The dylib's staging errors: a staging problem, not an image problem. */
const STAGING_ERROR_RE = /Sticker must use imsg's trusted staging directory|Could not securely open sticker (?:directory|image)/i;

export function isStickerStagingRefusal(err: unknown): boolean {
  return err instanceof Error && STAGING_ERROR_RE.test(err.message);
}

export interface StickerStagingDiagnosis {
  /** imsg's trusted staging root for stickers. */
  stagingRoot: string;
  /** Per-component observation, in walk order from $HOME down. */
  checked: Record<string, string>;
  /** One-line conclusion naming the broken component and its remedy. */
  verdict: string;
}

/** First component failing the dylib's tests. Read-only, never throws. Tomo and Messages run as one user, so the uid check holds. */
export function stickerStagingDiagnosis(home: string = homedir()): StickerStagingDiagnosis {
  const components = ["Library", "Messages", "Attachments", "imsg", "stickers"];
  const stagingRoot = join(home, ...components);
  const checked: Record<string, string> = {};
  const uid = typeof process.getuid === "function" ? process.getuid() : null;

  let current = home;
  // $HOME itself is the walk's anchor and is checked first by the dylib.
  const paths = [home, ...components.map((_, i) => join(home, ...components.slice(0, i + 1)))];
  for (const p of paths) {
    current = p;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      // `imsg`/`stickers` are created (0755-default / 0700) during staging;
      // absent is a normal pre-first-send state, not a refusal cause.
      const createdOnDemand = p === join(home, "Library", "Messages", "Attachments", "imsg")
        || p === stagingRoot;
      checked[p] = "absent";
      if (createdOnDemand) continue;
      return {
        stagingRoot,
        checked,
        verdict: `${p} does not exist — the imsg staging path cannot be created under it`,
      };
    }
    const mode = (st.mode & 0o7777).toString(8).padStart(4, "0");
    checked[p] = `mode=${mode} uid=${st.uid}${st.isSymbolicLink() ? " symlink" : ""}`;
    if (st.isSymbolicLink()) {
      return {
        stagingRoot,
        checked,
        verdict: `${p} is a symbolic link: the imsg bridge opens the staging path with O_NOFOLLOW and refuses `
          + "any symlinked component; the sticker staging chain must be plain directories",
      };
    }
    if (!st.isDirectory()) {
      return {
        stagingRoot,
        checked,
        verdict: `${p} is not a directory; the imsg bridge requires a plain directory chain to the staging root`,
      };
    }
    if (uid !== null && st.uid !== uid) {
      return {
        stagingRoot,
        checked,
        verdict: `${p} is owned by uid ${st.uid}, not the current user (${uid}): the imsg bridge requires every `
          + `component to be user-owned; fix with \`chown ${uid} '${p}'\``,
      };
    }
    if ((st.mode & 0o002) !== 0) {
      return {
        stagingRoot,
        checked,
        verdict: `${p} is world-writable (mode ${mode}): the imsg bridge's staging-hygiene walk refuses any `
          + `world-writable ancestor; fix with \`chmod o-w '${p}'\` and retry the sticker send`,
      };
    }
  }

  return {
    stagingRoot,
    checked,
    verdict: "every ancestor of the staging root passes the dylib's hygiene checks from this process's view, "
      + "so the refusal is not a filesystem-permission problem — no chmod and no relaunch will change it. "
      + "It is also no longer openclaw/imsg#211: the dylib used to begin its secure walk at $HOME, which "
      + "Messages.app's sandbox denies, and that was fixed in imsg v0.14.0 (native sticker send verified "
      + "working on 0.14.1 on 2026-08-24). On a current imsg this combination is uncharacterised — report the "
      + `bridge error verbatim instead of naming a cause we no longer have evidence for. Path checked: ${current}`,
  };
}
