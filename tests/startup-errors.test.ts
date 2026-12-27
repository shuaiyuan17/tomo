import { describe, expect, it } from "vitest";
import { explainChannelStartError, explainStartupFailure, fullDiskAccessHolder } from "../src/startup-errors.js";
import { WebNotServing } from "../src/channels/web.js";
import { ImsgRpcResponseError } from "../src/channels/imsg-rpc-connection.js";

function rpcError(detail: string) {
  return new ImsgRpcResponseError("imsg rpc watch.subscribe failed (-32002) Database unavailable", {
    code: -32002, data: { path: "/x/chat.db", detail, retryable: true }, publicMessage: "imsg rpc watch.subscribe failed (-32002) Database unavailable",
  });
}

describe("explainChannelStartError", () => {
  it("names Full Disk Access, and who needs it, when imsg cannot open chat.db", () => {
    const err = rpcError("The configured Messages database could not be opened read-only. Verify the path and grant Full Disk Access to the supervising process, then retry.");
    const fromTerminal = explainChannelStartError("imessage", err, { TERM_PROGRAM: "iTerm.app" }, "/opt/homebrew/bin/node");
    expect(fromTerminal.reason).toMatch(/Full Disk Access is missing/);
    expect(fromTerminal.fix).toMatch(/iTerm/);
    const underLaunchd = explainChannelStartError("imessage", err, { XPC_SERVICE_NAME: "ai.tomo" }, "/opt/homebrew/opt/node@22/bin/node");
    expect(underLaunchd.fix).toMatch(/\/opt\/homebrew\/opt\/node@22\/bin\/node/);
  });

  it("tells a missing Messages database apart from a missing permission", () => {
    const err = rpcError("The configured Messages database does not exist. Create or copy chat.db at this path, then retry.");
    const problem = explainChannelStartError("imessage", err, {});
    expect(problem.reason).toMatch(/no Messages database/);
    expect(problem.fix).toMatch(/Open Messages/);
  });

  it("says how to install imsg when it is not found", () => {
    const err = Object.assign(new Error("spawn imsg ENOENT"), { code: "ENOENT", syscall: "spawn imsg" });
    expect(explainChannelStartError("imessage", err, {})).toMatchObject({
      reason: expect.stringMatching(/isn't installed/), fix: expect.stringMatching(/brew install steipete\/tap\/imsg/),
    });
  });

  it("says the Telegram token is wrong on 401 and 404", () => {
    for (const code of [401, 404]) {
      const err = Object.assign(new Error(`Call to 'getMe' failed! (${code}: Unauthorized)`), { name: "GrammyError", error_code: code });
      expect(explainChannelStartError("telegram", err).reason).toMatch(/doesn't accept the bot token/);
    }
  });

  it("never shows a Telegram token from an unknown error", () => {
    const err = new Error("request to https://api.telegram.org/bot123456:ABC-def_ghi/getMe failed");
    expect(explainChannelStartError("telegram", err).reason).not.toMatch(/ABC-def/);
  });

  it("falls back to the first line, clipped", () => {
    expect(explainChannelStartError("web", new Error("first\nsecond")).reason).toBe("first");
    expect(explainChannelStartError("web", new Error("x".repeat(500))).reason.length).toBeLessThanOrEqual(240);
  });
});

describe("fullDiskAccessHolder", () => {
  it("falls back to a plain description for an unknown terminal", () => {
    expect(fullDiskAccessHolder({}, "/usr/bin/node")).toBe("the terminal app you started Tomo from");
  });
});

describe("explainStartupFailure", () => {
  it("points at the channels when none started", () => {
    const err = Object.assign(new Error("x"), { name: "NoChannelStartedError" });
    expect(explainStartupFailure(err).reason).toMatch(/None of the channels/);
  });
});

describe("explainChannelStartError: imsg spawn failure folded into the subscribe error", () => {
  it("still says imsg is missing", () => {
    const err = new ImsgRpcResponseError("imsg rpc watch.subscribe not sent: the imsg rpc child never started (spawn error: spawn /nonexistent/imsg ENOENT)");
    expect(explainChannelStartError("imessage", err, {}).reason).toMatch(/isn't installed/);
  });
});

describe("explainChannelStartError: edge cases", () => {
  it("recognises a missing imsg at a path with spaces", () => {
    const err = new Error("imsg rpc watch.subscribe not sent: the imsg rpc child never started (spawn error: spawn /Applications/My Tools/imsg ENOENT)");
    expect(explainChannelStartError("imessage", err, {})).toMatchObject({ setup: true, reason: expect.stringMatching(/isn't installed/) });
  });

  it("keeps a Telegram token out of the overall failure reason", () => {
    const err = new Error("request to https://api.telegram.org/bot1234567890:AAH-abcdefghijklmnopqrstuvwxyz012345/getMe failed");
    expect(explainStartupFailure(err).reason).not.toMatch(/AAH-abc/);
  });

  it("marks only the known setup mistakes as setup problems", () => {
    expect(explainChannelStartError("telegram", Object.assign(new Error("x"), { name: "HttpError" })).setup).toBeFalsy();
    expect(explainChannelStartError("imessage", new Error("timed out")).setup).toBeFalsy();
  });
});

describe("explainChannelStartError: the web UI", () => {
  const never = new Promise<void>(() => {});
  it("names the busy port and the config key, and keeps trying (not a setup problem)", () => {
    const problem = explainChannelStartError("web", new WebNotServing("port in use", 9465, never));
    expect(problem.reason).toBe("Another program is using the web UI's port (9465), so the web UI is not reachable.");
    expect(problem.fix).toContain("web.port");
    expect(problem.setup).toBeUndefined();
  });

  it("says an install without the built UI needs reinstalling, as a setup problem", () => {
    expect(explainChannelStartError("web", new WebNotServing("web UI files missing", 9465, never))).toEqual({
      setup: true,
      reason: "This Tomo install has no web UI files (dist/web-assets), so the web UI is not reachable.",
      fix: "Reinstall Tomo (`npm install -g tomo-ai`), or run `npm run build` in a source checkout, then `tomo restart`.",
    });
  });

  it("passes any other failure on as the supervisor named it", () => {
    expect(explainChannelStartError("web", new WebNotServing("startup timed out", 9465, never))).toEqual({ reason: "The web UI is not serving (startup timed out)." });
  });

  it("says only that it is not serving when no failure was named", () => {
    expect(explainChannelStartError("web", new WebNotServing(null, 9465, never))).toEqual({ reason: "The web UI is not serving." });
  });

  it("says what to do when the access token cannot be kept", () => {
    expect(explainChannelStartError("web", new WebNotServing("web token unusable", 9465, never))).toMatchObject({
      setup: true, reason: expect.stringContaining("~/.tomo/web-token") as unknown, fix: expect.stringContaining("if it is a folder, remove it") as unknown,
    });
  });
});
