/**
 * The web UI's private access link, for the person at this Mac's terminal.
 *
 * The link carries the web token, so the daemon keeps it out of its own log
 * and writes it only to `<tomoHome>/web-access.log` (0600). The CLI prints it
 * to the terminal of the user who owns that file: `tomo start`, `tomo init`
 * and `tomo web`. Never `tomo status`, whose output gets pasted into reports.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readWebStatus, type WebStatusRecord } from "../web/status-file.js";
import { sleep } from "../sleep.js";

export function webAccessLogPath(tomoHome: string): string {
  return join(tomoHome, "web-access.log");
}

/** Every link in web-access.log (local, then the Tailscale one when web.externalOrigin is set). */
export function readWebAccessLinks(tomoHome: string): string[] {
  try {
    return readFileSync(webAccessLogPath(tomoHome), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** The local (127.0.0.1) link from web-access.log, or null. */
export function readWebAccessLink(tomoHome: string): string | null {
  try {
    const lines = readFileSync(webAccessLogPath(tomoHome), "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.find((l) => l.startsWith("http://127.0.0.1:")) ?? lines[0] ?? null;
  } catch {
    return null;
  }
}

export type WebLinkOutcome =
  | { kind: "ready"; link: string }
  | { kind: "not-ready"; record: WebStatusRecord | null };

/**
 * Wait until the web UI of daemon `daemonPid` is serving, then read its link.
 * The record names the daemon that wrote it, so an earlier run's never counts.
 */
export async function awaitWebAccessLink(opts: {
  tomoHome: string;
  daemonPid: number;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<WebLinkOutcome> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const pollMs = opts.pollMs ?? 250;
  const started = Date.now();
  for (;;) {
    const raw = readWebStatus(opts.tomoHome);
    const record = raw && raw.daemonPid === opts.daemonPid ? raw : null;
    if (record?.state === "running") {
      const link = readWebAccessLink(opts.tomoHome);
      if (link) return { kind: "ready", link };
    }
    if (record && (record.state === "failed" || record.state === "backoff")) return { kind: "not-ready", record };
    if (Date.now() - started >= timeoutMs) return { kind: "not-ready", record };
    await sleep(pollMs);
  }
}

/** What to print about the web UI once the daemon is up. */
export function renderWebLink(outcome: WebLinkOutcome): string[] {
  if (outcome.kind === "ready") {
    return [
      `Open Tomo in your browser: ${outcome.link}`,
      "  This link is your private key to Tomo; don't share it. `tomo web` prints it again.",
    ];
  }
  const error = outcome.record?.lastError;
  if (outcome.record && (outcome.record.state === "failed" || outcome.record.state === "backoff")) {
    return [`The web UI could not start${error ? ` (${error})` : ""}. \`tomo status\` shows more.`];
  }
  return ["The web UI is still starting. Run `tomo web` in a moment for its link."];
}

/** `tomo web`: print the access link (or say why there is none), optionally open it. */
export async function runWebCommand(opts: { open?: boolean }): Promise<number> {
  const { config } = await import("../config.js");
  const { getRunningPid } = await import("./status-info.js");
  if (!config.web?.enabled) {
    console.error("The web UI is off. Set web.enabled to true in config.json, then run `tomo restart`.");
    return 1;
  }
  const pid = getRunningPid();
  if (pid === null) {
    console.error("Tomo is not running. Start it with `tomo start`; it prints the link.");
    return 1;
  }
  const outcome = await awaitWebAccessLink({ tomoHome: config.tomoHome, daemonPid: pid, timeoutMs: 3_000 });
  const lines = renderWebLink(outcome);
  if (outcome.kind !== "ready") {
    for (const line of lines) console.error(line);
    return 1;
  }
  for (const line of lines) console.log(line);
  const origin = config.web.externalOrigin;
  const tailnet = origin ? readWebAccessLinks(config.tomoHome).find((l) => l.startsWith(`${origin}/`)) : undefined;
  if (tailnet) console.log(`From your tailnet (Tomo for iOS, your other devices): ${tailnet}`);
  if (opts.open && process.platform === "darwin") {
    const { spawn } = await import("node:child_process");
    spawn("open", [outcome.link], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
  return 0;
}
