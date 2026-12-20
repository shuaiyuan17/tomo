import { describe, it, expect } from "vitest";
import {
  AUTOSTART_REINSTALL_COMMAND,
  buildPlist,
  checkAutostartDrift,
  LAUNCH_AGENT_EXIT_TIMEOUT_SEC,
  parsePlist,
  plistDrift,
  stableNodePath,
} from "../src/cli/service.js";
import { DAEMON_STOP_TIMEOUT_MS } from "../src/cli/pidfile.js";

describe("LaunchAgent respawn throttle", () => {
  it("pairs KeepAlive with a ThrottleInterval", () => {
    // KeepAlive + launchd's 10s default means a deterministically-failing
    // start (pid file held by a recycled pid, uncaught exception on a bad
    // config, metrics port already bound) relaunches six times a minute
    // forever. The throttle bounds the loop without slowing real recovery.
    const plist = buildPlist();
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
  });

  it("restarts only on a failed exit, so a setup problem (exit 0) is not retried forever", () => {
    expect(parsePlist(buildPlist()).KeepAlive).toEqual({ SuccessfulExit: false });
  });

  it("gives the daemon its full bounded shutdown before launchd SIGKILLs it", () => {
    // launchd's default ExitTimeOut is 20s. Tomo's graceful shutdown may run
    // up to SHUTDOWN_DEADLINE_MS (50s), so without this key every `launchctl
    // bootout`, every restart through launchd, and every logout would SIGKILL
    // the daemon mid-flush — after the registry save had started and before
    // the transcript was written.
    expect(LAUNCH_AGENT_EXIT_TIMEOUT_SEC).toBe(Math.ceil(DAEMON_STOP_TIMEOUT_MS / 1000));
    expect(LAUNCH_AGENT_EXIT_TIMEOUT_SEC).toBeGreaterThanOrEqual(33);
    expect(buildPlist()).toMatch(
      new RegExp(`<key>ExitTimeOut</key>\\s*<integer>${LAUNCH_AGENT_EXIT_TIMEOUT_SEC}</integer>`),
    );
  });
});

describe("LaunchAgent process group", () => {
  // When Tomo exits, crashed or killed, launchd kills what is left of its
  // process group: the imsg child, Claude CLI sessions, stdio MCP servers.
  // Nothing else reaps them; with AbandonProcessGroup they would outlive it.
  it("leaves AbandonProcessGroup unset, so launchd reaps Tomo's children", () => {
    expect(parsePlist(buildPlist())).not.toHaveProperty("AbandonProcessGroup");
    expect(buildPlist()).not.toMatch(/<key>AbandonProcessGroup<\/key>/);
  });
});

describe("LaunchAgent scheduling priority", () => {
  it("runs the daemon as an interactive process", () => {
    expect(buildPlist()).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  });
});

describe("stableNodePath", () => {
  const keg = "/opt/homebrew/Cellar/node@22/22.22.0/bin/node";
  const links: Record<string, string> = {
    [keg]: keg,
    "/opt/homebrew/opt/node@22/bin/node": keg,
    "/opt/homebrew/bin/node": keg,
  };
  const deps = (table: Record<string, string>) => ({
    exists: (p: string) => p in table,
    realpath: (p: string) => {
      if (!(p in table)) throw new Error("ENOENT");
      return table[p];
    },
  });

  it("swaps a versioned Homebrew keg for the formula's stable opt link", () => {
    expect(stableNodePath(keg, deps(links))).toBe("/opt/homebrew/opt/node@22/bin/node");
  });

  it("falls back to the prefix bin link when there is no opt link", () => {
    const rest = { ...links };
    delete rest["/opt/homebrew/opt/node@22/bin/node"];
    expect(stableNodePath(keg, deps(rest))).toBe("/opt/homebrew/bin/node");
  });

  it("never picks a link that points at a different node", () => {
    const other = { [keg]: keg, "/opt/homebrew/opt/node@22/bin/node": "/elsewhere", "/opt/homebrew/bin/node": "/elsewhere" };
    expect(stableNodePath(keg, deps(other))).toBe(keg);
  });

  it("leaves non-Homebrew paths alone", () => {
    expect(stableNodePath("/usr/local/bin/node", deps({}))).toBe("/usr/local/bin/node");
  });

  it("keeps the versioned keg out of the generated plist", () => {
    const plist = buildPlist({ nodePath: stableNodePath(keg, deps(links)), cliPath: "/x/dist/cli.js", home: "/Users/me" });
    expect(plist).not.toContain("/Cellar/");
    expect(plist).toContain("<string>/opt/homebrew/opt/node@22/bin/node</string>");
  });
});

// The plist an older version installed: versioned node path, no throttle,
// no exit grace period, no process type.
const OLD_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>ai.tomo</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/Cellar/node@22/22.22.0/bin/node</string>
        <string>/Users/me/link/tomo/dist/cli.js</string>
        <string>start</string>
        <string>--foreground</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>/Users/me</string>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>TOMO_LOG_FILE</key>
        <string>/Users/me/.tomo/logs/tomo.log</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/Users/me/.tomo/logs/launchd.out.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/me/.tomo/logs/launchd.err.log</string>
    <key>WorkingDirectory</key>
    <string>/Users/me</string>
</dict>
</plist>
`;

describe("plistDrift", () => {
  const inputs = { nodePath: "/opt/homebrew/opt/node@22/bin/node", cliPath: "/Volumes/disk/tomo/dist/cli.js", home: "/Users/me" };
  const rendered = buildPlist(inputs);
  const sameCli = (a: string, b: string) =>
    a === b || (a === "/Users/me/link/tomo/dist/cli.js" && b === "/Volumes/disk/tomo/dist/cli.js");

  it("reports nothing when the installed plist is what would be written", () => {
    expect(plistDrift(rendered, rendered)).toEqual([]);
  });

  it("reports every field an old plist is missing or has wrong", () => {
    const diffs = plistDrift(OLD_PLIST, rendered, sameCli);
    expect(diffs).toEqual([
      `ProgramArguments[0]: "/opt/homebrew/Cellar/node@22/22.22.0/bin/node", expected "/opt/homebrew/opt/node@22/bin/node"`,
      // An old plist restarts on every exit; the drift warning is how its
      // owner learns to run `tomo autostart reinstall`.
      `KeepAlive: true, expected {"SuccessfulExit":false}`,
      "ThrottleInterval: missing, expected 30",
      `ExitTimeOut: missing, expected ${LAUNCH_AGENT_EXIT_TIMEOUT_SEC}`,
      `ProcessType: missing, expected "Interactive"`,
    ]);
  });

  it("treats the CLI script as unchanged when both paths are the same file", () => {
    expect(plistDrift(OLD_PLIST, rendered, sameCli).some((d) => d.startsWith("ProgramArguments[1]"))).toBe(false);
    expect(plistDrift(OLD_PLIST, rendered).some((d) => d.startsWith("ProgramArguments[1]"))).toBe(true);
  });

  it("counts whitespace inside a string as part of its value", () => {
    const spaced = rendered.replace("<string>/opt/homebrew/opt/node@22/bin/node</string>", "<string>/opt/homebrew/opt/node@22/bin/node </string>");
    expect(plistDrift(spaced, rendered)).toHaveLength(1);
  });

  it("reports keys the current version no longer writes", () => {
    const extra = rendered.replace("<key>RunAtLoad</key>", "<key>Nice</key>\n    <integer>5</integer>\n    <key>RunAtLoad</key>");
    expect(plistDrift(extra, rendered)).toEqual(["Nice: not expected (installed 5)"]);
  });

  it("reports an unreadable plist instead of throwing", () => {
    expect(plistDrift("not a plist", rendered)).toEqual([expect.stringContaining("unreadable")]);
    // Cut off right after the root dict: parses, but launchd would reject it.
    expect(plistDrift(rendered.replace(/<\/plist>\s*$/, ""), rendered)).toEqual([expect.stringContaining("unreadable")]);
  });

  it("accepts equivalent XML spellings without reporting drift", () => {
    const respelled = rendered
      .replace(/<true\/>/g, "<true />")
      .replace("/Volumes/disk/tomo/dist/cli.js", "/Volumes/disk/tomo&#47;dist/cli.js");
    expect(plistDrift(respelled, rendered)).toEqual([]);
  });

  it("reads back what buildPlist writes, escapes included", () => {
    const odd = buildPlist({ ...inputs, home: "/Users/a&b" });
    expect(parsePlist(odd).WorkingDirectory).toBe("/Users/a&b");
  });
});

describe("checkAutostartDrift", () => {
  const rendered = buildPlist({ nodePath: "/opt/homebrew/opt/node@22/bin/node", cliPath: "/x/cli.js", home: "/Users/me" });

  it("returns the differences and the reinstall command when they disagree", () => {
    const drift = checkAutostartDrift({ plistPath: "/p.plist", readInstalled: () => OLD_PLIST, render: () => rendered });
    expect(drift?.reinstallCommand).toBe(AUTOSTART_REINSTALL_COMMAND);
    expect(drift?.differences).toContain(`ExitTimeOut: missing, expected ${LAUNCH_AGENT_EXIT_TIMEOUT_SEC}`);
  });

  it("reports a plist it cannot read instead of calling it up to date", () => {
    const drift = checkAutostartDrift({
      plistPath: "/p.plist",
      readInstalled: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); },
      render: () => rendered,
    });
    expect(drift?.differences).toEqual([expect.stringContaining("could not be read")]);
  });

  it("returns null when they agree or nothing is installed", () => {
    expect(checkAutostartDrift({ plistPath: "/p.plist", readInstalled: () => rendered, render: () => rendered })).toBeNull();
    expect(checkAutostartDrift({
      plistPath: "/p.plist",
      readInstalled: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      render: () => rendered,
    })).toBeNull();
  });
});
