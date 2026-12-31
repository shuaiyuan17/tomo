/**
 * How this Tomo was installed, told from where its code is: the daemon and the
 * command line run the same files, whichever node runs them. Anything that
 * differs between installs (the LaunchAgent's program, who holds a macOS
 * permission, how to reinstall) asks here.
 */
import { basename, dirname, join, resolve, sep } from "node:path";
import { PACKAGE_ROOT } from "./package-files.js";

interface AppInstall {
  kind: "app";
  /** The bundle's folder name, as Finder and System Settings show it: `Tomo.app`, `Tomo Dev.app`. */
  name: string;
  bundlePath: string;
  /** What launchd runs, without arguments: it starts the bundle's own node on the bundle's own code. */
  launcherPath: string;
}

export type Install = { kind: "npm" } | { kind: "source" } | AppInstall;

const APP_CODE_DIR = join("Contents", "Resources", "app");
const APP_LAUNCHER = join("Contents", "MacOS", "Tomo");

/** `packageRoot` comes from `import.meta.url`, where Node has already followed links: an `npm link` is the checkout it points at. */
export function detectInstall(packageRoot: string): Install {
  const root = resolve(packageRoot);
  const bundlePath = dirname(dirname(dirname(root)));
  if (bundlePath.endsWith(".app") && root === join(bundlePath, APP_CODE_DIR)) {
    return { kind: "app", name: basename(bundlePath), bundlePath, launcherPath: join(bundlePath, APP_LAUNCHER) };
  }
  return basename(dirname(root)) === "node_modules" ? { kind: "npm" } : { kind: "source" };
}

export const INSTALL: Install = detectInstall(PACKAGE_ROOT);

/** The app when `execPath` is the bundle's own node: only then does macOS count what the process does as the app's. */
export function appRunning(execPath: string): AppInstall | null {
  return INSTALL.kind === "app" && execPath.startsWith(INSTALL.bundlePath + sep) ? INSTALL : null;
}

/** The program macOS asks about when Tomo starts at login. */
export function loginProgram(): string {
  return INSTALL.kind === "app" ? INSTALL.name : "node";
}

const NPM_INSTALL = "npm install -g tomo-ai";
const NPM_REINSTALL = {
  plain: `Tomo: ${NPM_INSTALL}`,
  code: `Tomo: \`${NPM_INSTALL}\``,
  parens: `Tomo (\`${NPM_INSTALL}\`)`,
  with: `with \`${NPM_INSTALL}\``,
  again: `Tomo again (\`${NPM_INSTALL}\`)`,
};

/** What follows "reinstall" (`again`: "install the newer") in a sentence; the style is how that sentence sets the npm command. */
export function reinstallTarget(style: keyof typeof NPM_REINSTALL, install: Install = INSTALL): string {
  if (install.kind !== "app") return NPM_REINSTALL[style];
  return style === "again" ? `${install.name} again` : install.name;
}
