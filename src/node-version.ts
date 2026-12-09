/**
 * Which Node.js versions Tomo runs on (package.json `engines`), checked before
 * anything else loads. npm only warns about `engines`, and on an older Node
 * the first sign used to be a crash loading `node:sqlite`.
 *
 * No imports, and nothing newer than the syntax every Node since 16 parses:
 * this module runs first, on whatever Node the person has.
 */
export const SUPPORTED_NODE = "22.16 or newer in the 22 line, or 24 and newer";

export function nodeSupported(version: string): boolean {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  if (major === 22) return minor >= 16;
  return major >= 24;
}

/** The sentence to print on an unsupported Node; null when this one is fine. */
export function nodeVersionProblem(version: string): string | null {
  if (nodeSupported(version)) return null;
  return [
    `Tomo needs Node.js ${SUPPORTED_NODE}; this is Node ${version.replace(/^v/, "")}.`,
    "Install Node 24 (with Homebrew: brew install node@24, or from https://nodejs.org), then reinstall Tomo: npm install -g tomo-ai",
  ].join("\n");
}
