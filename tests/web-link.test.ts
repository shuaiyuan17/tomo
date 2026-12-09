import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { awaitWebAccessLink, readWebAccessLink, renderWebLink } from "../src/cli/web-link.js";
import { writeWebStatus, type WebStatusRecord } from "../src/web/status-file.js";
import { assertChannelsConfigured } from "../src/config.js";

const LINK = "http://127.0.0.1:19465/?t=tomo_web_" + "a".repeat(64);
let home: string;
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

function record(o: Partial<WebStatusRecord>): WebStatusRecord {
  return { state: "running", port: 19465, targetPort: 19465, pid: 2, restarts: 0, nextRetryAt: null, lastError: null, daemonPid: 100, updatedAt: Date.now(), ...o };
}

describe("the web access link", () => {
  it("is printed once the running daemon's web UI is serving", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-web-link-"));
    writeFileSync(join(home, "web-access.log"), `${LINK}\nhttps://mac.example.ts.net/?t=x\n`);
    writeWebStatus(home, record({}));
    const outcome = await awaitWebAccessLink({ tomoHome: home, daemonPid: 100, timeoutMs: 100, pollMs: 10 });
    expect(outcome).toEqual({ kind: "ready", link: LINK });
    expect(renderWebLink(outcome)[0]).toBe(`Open Tomo in your browser: ${LINK}`);
  });

  it("is not taken from an earlier daemon's record", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-web-link-"));
    writeFileSync(join(home, "web-access.log"), `${LINK}\n`);
    writeWebStatus(home, record({ daemonPid: 99 }));
    const outcome = await awaitWebAccessLink({ tomoHome: home, daemonPid: 100, timeoutMs: 50, pollMs: 10 });
    expect(outcome.kind).toBe("not-ready");
    expect(renderWebLink(outcome).join("\n")).toContain("still starting");
  });

  it("says when the web UI could not start", async () => {
    home = mkdtempSync(join(tmpdir(), "tomo-web-link-"));
    writeWebStatus(home, record({ state: "backoff", port: null, lastError: "port in use", nextRetryAt: Date.now() + 1000 }));
    const outcome = await awaitWebAccessLink({ tomoHome: home, daemonPid: 100, timeoutMs: 1000, pollMs: 10 });
    expect(renderWebLink(outcome)).toEqual(["The web UI could not start (port in use). `tomo status` shows more."]);
  });

  it("reads nothing from a missing file", () => {
    expect(readWebAccessLink(join(tmpdir(), "no-such-tomo-home"))).toBeNull();
  });
});

describe("assertChannelsConfigured", () => {
  it("accepts the web UI on its own", () => {
    expect(() => assertChannelsConfigured({ telegramToken: undefined, imessageProvider: undefined, web: { enabled: true, port: 9465 } } as never)).not.toThrow();
  });
  it("refuses when there is no channel and the web UI is off", () => {
    expect(() => assertChannelsConfigured({ telegramToken: undefined, imessageProvider: undefined, web: { enabled: false, port: 9465 } } as never)).toThrow(/web UI is off/);
  });
});
