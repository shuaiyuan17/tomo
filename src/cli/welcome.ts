/**
 * The welcome a new install sees (not an npm `postinstall`, which current npm
 * does not run by default): any `tomo` command run without a config says where
 * to begin, until `tomo init` has run.
 */
const QUIET = new Set(["init", "start", "help", "-h", "--help", "-V", "--version"]);

export function welcomeText(argv: readonly string[], configExists: boolean, toTerminal: boolean): string | null {
  // Only for a person at a terminal: scripts, agents and the daemon parse
  // stderr (some commands write JSON errors there).
  if (configExists || !toTerminal) return null;
  const command = argv[2];
  // `init` is the answer; `start` says "run tomo init first" itself; help and version are asked-for output.
  if (command !== undefined && QUIET.has(command)) return null;
  return "Welcome to Tomo! It isn't set up yet: run `tomo init` first (it takes a few minutes).\n";
}
