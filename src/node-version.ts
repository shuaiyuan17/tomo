/**
 * Checked before anything else loads: npm only warns about `engines`, and an
 * older Node would crash on `node:sqlite`. No imports and old syntax only.
 */
const SUPPORTED_NODE = "24 or newer";

export function nodeSupported(version: string): boolean {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return major >= 24;
}

/** The sentence to print on an unsupported Node; null when this one is fine. `reinstall`: `reinstallTarget("plain")`. */
export function nodeVersionProblem(version: string, reinstall: string): string | null {
  if (nodeSupported(version)) return null;
  return [
    `Tomo needs Node.js ${SUPPORTED_NODE}; this is Node ${version.replace(/^v/, "")}.`,
    `Install Node 24 (with Homebrew: brew install node@24, or from https://nodejs.org), then reinstall ${reinstall}`,
  ].join("\n");
}
