import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { withHarness, INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const H = await import("./helpers/ingress-harness.js");
type Msg = import("./helpers/ingress-harness.js").Msg;
const { checkIngress, factsOf, interruptedNotesOf } = await import("./helpers/ingress-checker.js");
const { scriptedSdk } = await import("./helpers/scripted-sdk.js");
const { heldTurn } = await import("./helpers/ingress-scenarios.js");

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });
const { writeFileSync, readFileSync, mkdirSync, rmSync } = await import("node:fs");
const { join } = await import("node:path");
const { ATTACHMENT_NOT_RESTORED, INBOX_STALE_NOT_PROCESSED } = await import("../src/agent/durable-inbox.js");
const { INBOX_GIVEN_UP_NOT_PROCESSED } = await import("../src/agent/inbound-replay.js");

/**
 * IR9, synthetic work: a cron or heartbeat turn is not durable (no inbox row):
 * a crash in it is not replayed, deliberately (the scheduler owns its
 * retries). Messages queued behind it are, in their own turn.
 */
describe("IR9: cron work is not durable, the messages behind it are", () => {
  it("a crash in a cron turn: the cron prompt does not run again; the message queued behind it is replayed", async () => {
    await withHarness({ config: { steering: false } }, async (h) => {
      scriptedSdk.script((prompt) => [{ gate: "cron" }, { text: `re:${prompt}` }, { result: "success" }]);
      await h.boot();
      h.cron(H.OWNER_KEY, "CRON check weather");
      await h.quiesce();
      await h.send(H.ownerMsg("i1", "india behind cron"));
      expect(h.disk().rows.map((r) => [r.msgId, r.status])).toEqual([["i1", "received"]]);
      h.kill("in the cron turn");
      await h.boot();
      const prompts = h.turns().filter((t) => t.world === 2).flatMap((t) => t.prompts).join("\n");
      expect(prompts).not.toContain("CRON check weather");
      expect(prompts).toContain("india behind cron");
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});

/**
 * IR10, unreadable is not empty: a database that fails its startup check is
 * left as it was, and the owner told. The daemon runs on without an inbox
 * (store-wiring `openInbox`), so what it takes is held in memory only.
 */
describe("IR10: a damaged database", () => {
  it("is left untouched and the owner told", async () => {
    await withHarness({}, async (h) => {
      const file = join(h.home, "data", "tomo.db");
      const garbage = "this is not a database at all\n".repeat(200);
      writeFileSync(file, garbage);
      await h.boot();
      expect(h.trace.flatMap((e) => (e.type === "deliver" ? [e.text] : []))).toEqual([expect.stringMatching(/failed its startup check\. Tomo has not changed it/)]);
      await h.send(H.ownerMsg("f1", "foxtrot"));
      await h.stop();
      expect(readFileSync(file, "utf8")).toBe(garbage);
    });
  });

  it("Q5: with no inbox, imsg is told a message was taken that exists only in memory and a crash then loses it, as the notice says", async () => {
    await withHarness({}, async (h) => {
      writeFileSync(join(h.home, "data", "tomo.db"), "this is not a database at all\n".repeat(200));
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      const notices = h.trace.flatMap((e) => (e.type === "deliver" ? [e.text] : []));
      expect(notices).toEqual([expect.stringContaining("Incoming messages are not crash-safe until `tomo db repair` is run with Tomo stopped")]);
      await h.send(H.ownerMsg("f2", "foxtrot held in memory"));
      h.kill("mid turn");
      await h.boot();
      expect(checkIngress(factsOf(h)), "Q5 (kept): no inbox, no custody").toEqual(["acked-undurable:f2", "lost:f2"]);
    });
  });
});

describe("Q5: the notice in every locale", () => {
  it("with the inbox off by config, the notice does not promise that a repair makes messages crash-safe", async () => {
    await withHarness({ config: { inbox: false } }, async (h) => {
      writeFileSync(join(h.home, "data", "tomo.db"), "this is not a database at all\n".repeat(200));
      await h.boot();
      const notices = h.trace.flatMap((e) => (e.type === "deliver" ? [e.text] : []));
      expect(notices).toEqual([expect.stringMatching(/failed its startup check\. Tomo has not changed it/)]);
      expect(notices[0]).not.toContain("crash-safe");
      await h.stop();
    });
  });

  it("the Chinese notice names `tomo db repair` as often as the English one: the messages sentence is there too", async () => {
    const { notices: en } = await import("../src/i18n/catalogs/en/notices.js");
    const { notices: zh } = await import("../src/i18n/catalogs/zh-Hans/notices.js");
    const repairs = (text: string) => text.split("`tomo db repair`").length - 1;
    expect(repairs(en.databaseDamaged)).toBe(2);
    expect(repairs(zh.databaseDamaged)).toBe(repairs(en.databaseDamaged));
    expect([repairs(en.databaseDamagedInboxOff), repairs(zh.databaseDamagedInboxOff)]).toEqual([1, 1]);
  });
});

/**
 * IR11, attachments: what a replayed row references either exists or the
 * replay says it does not.
 */
describe("IR11: attachments at replay", () => {
  const withPicture = (h: InstanceType<typeof H.IngressHarness>, id: string, text: string) => {
    const path = join(h.home, "media", `${id}.jpg`);
    mkdirSync(join(h.home, "media"), { recursive: true });
    writeFileSync(path, "jpeg");
    return { path, msg: { ...H.ownerMsg(id, text), images: [{ data: "anBlZw==", mediaType: "image/jpeg", savedPath: path }] } satisfies Msg };
  };

  it("received at the crash, its file gone: replayed with a line saying an attachment could not be restored", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      const { path, msg } = withPicture(h, "p1", "papa picture");
      await h.boot();
      await h.send(msg);
      rmSync(path);
      await h.boot();
      const [turn] = h.turns().filter((t) => t.world === 2);
      expect(turn!.prompts[0]).toMatch(/papa picture\n\[an attachment sent with this message could not be restored after Tomo restarted\]$/);
      await h.stop();
    });
  });

  it("F5 (fixed): started at the crash, its file gone: the interrupted note says the file no longer exists", async () => {
    await withHarness({}, async (h) => {
      const { path, msg } = withPicture(h, "p2", "papa mid turn");
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(msg);
      h.kill("mid turn");
      rmSync(path);
      await h.boot();
      // On disk, or read by a turn: the same note.
      const [note] = interruptedNotesOf(factsOf(h), msg);
      expect(note!.note).toContain(`[attachment image/jpeg: ${path} (the file no longer exists)]`);
      await h.stop();
    });
  });

  it("started at the crash, its file still there: the interrupted note names it as it is", async () => {
    await withHarness({}, async (h) => {
      const { path, msg } = withPicture(h, "p4", "papa kept");
      scriptedSdk.script(heldTurn("g1"));
      await h.boot();
      await h.send(msg);
      h.kill("mid turn");
      await h.boot();
      const [note] = interruptedNotesOf(factsOf(h), msg);
      expect(note!.note).toContain(`[attachment image/jpeg: ${path}]`);
      await h.stop();
    });
  });

  it("F6 (fixed): given up after its replays: recorded as not processed, and the record says its picture was not restored", async () => {
    const crash = [1, 2, 3].map((world) => ({ world, kind: "inbox.start" as const }));
    await withHarness({ crash }, async (h) => {
      const { msg } = withPicture(h, "p5", "papa given up");
      await h.boot();
      await h.send(msg);
      await h.boot();
      await h.boot();
      await h.boot();
      expect(h.turns().filter((t) => t.world === 4)).toEqual([]);
      const lines = h.disk().transcripts.get("dm_owner") ?? [];
      expect(lines).toEqual([{ role: "user", content: "papa given up" }, { role: "assistant", content: `${INBOX_GIVEN_UP_NOT_PROCESSED}\n${ATTACHMENT_NOT_RESTORED}` }]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });

  it("F6 (fixed): too old to answer: recorded as not processed, and the record says its picture was not restored", async () => {
    await withHarness({ crash: [{ world: 1, kind: "inbox.start" }] }, async (h) => {
      const { msg } = withPicture(h, "p3", "papa stale");
      await h.boot();
      await h.send(msg);
      vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
      await h.boot();
      expect(h.turns()).toEqual([]);
      const lines = h.disk().transcripts.get("dm_owner") ?? [];
      expect(lines).toEqual([{ role: "user", content: "papa stale" }, { role: "assistant", content: `${INBOX_STALE_NOT_PROCESSED}\n${ATTACHMENT_NOT_RESTORED}` }]);
      expect(checkIngress(factsOf(h), { final: true })).toEqual([]);
      await h.stop();
    });
  });
});
