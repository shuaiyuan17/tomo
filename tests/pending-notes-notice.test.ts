import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PENDING_NOTES_NOTICE_MAX_TRIES, PENDING_NOTES_NOTICE_RETRY_MS, PendingNotesNotice, type PendingNotesNoticeHost } from "../src/agent/pending-notes-notice.js";

vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-notes-notice-")); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

function host(over: Partial<PendingNotesNoticeHost> = {}) {
  let marker: string[] | undefined;
  const sends: string[] = [];
  const h: PendingNotesNoticeHost & { sends: string[]; mark(files: string[] | undefined): void; marker(): string[] | undefined; stop: boolean } = {
    sends, stop: false,
    mark(files) { marker = files; },
    marker: () => marker,
    quarantined: () => marker,
    clear: (asides) => { marker = marker?.filter((a) => !asides.includes(a)); if (marker?.length === 0) marker = undefined; },
    notifyOwner: async (text) => { sends.push(text); return true; },
    hasOwner: () => true,
    stopping: () => h.stop,
    sessionsDir: () => dir,
    ...over,
  };
  return h;
}
const aside = (name: string) => { const path = join(dir, name); writeFileSync(path, "{not json"); return path; };
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("PendingNotesNotice", () => {
  it("sends nothing before start, then tells the owner once and clears the marker", async () => {
    const h = host();
    const notice = new PendingNotesNotice(h);
    h.mark([aside("_pending_notes.json.corrupt-1")]);
    notice.tell();
    await settle();
    expect(h.sends).toHaveLength(0);
    notice.start();
    await settle();
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]).toContain(join(dir, "_pending_notes.json.corrupt-1"));
    expect(h.marker()).toBeUndefined();
  });

  it("drops a named file that does not exist without a notice", async () => {
    const h = host();
    h.mark([join(dir, "_pending_notes.json.corrupt-7")]);
    new PendingNotesNotice(h).start();
    await settle();
    expect(h.sends).toHaveLength(0);
    expect(h.marker()).toBeUndefined();
  });

  it("retries a failed send after the delay, up to the limit, keeping the marker", async () => {
    const notifyOwner = vi.fn(async () => false);
    const h = host({ notifyOwner });
    h.mark([aside("_pending_notes.json.corrupt-2")]);
    new PendingNotesNotice(h).start();
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PENDING_NOTES_NOTICE_RETRY_MS - 1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PENDING_NOTES_NOTICE_RETRY_MS * PENDING_NOTES_NOTICE_MAX_TRIES * 2);
    expect(notifyOwner).toHaveBeenCalledTimes(PENDING_NOTES_NOTICE_MAX_TRIES);
    expect(h.marker()).toHaveLength(1);
  });

  it("does not retry with no owner, or once stopping; stop() drops a pending retry", async () => {
    const noOwner = host({ notifyOwner: vi.fn(async () => false), hasOwner: () => false });
    noOwner.mark([aside("_pending_notes.json.corrupt-3")]);
    new PendingNotesNotice(noOwner).start();
    await vi.advanceTimersByTimeAsync(PENDING_NOTES_NOTICE_RETRY_MS * 3);
    expect(noOwner.notifyOwner).toHaveBeenCalledTimes(1);

    const notifyOwner = vi.fn(async () => false);
    const h = host({ notifyOwner });
    h.mark([aside("_pending_notes.json.corrupt-4")]);
    const notice = new PendingNotesNotice(h);
    notice.start();
    await settle();
    notice.stop();
    await vi.advanceTimersByTimeAsync(PENDING_NOTES_NOTICE_RETRY_MS * 3);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    h.stop = true;
    notice.tell();
    await settle();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });

  it("a file moved aside while a notice is being sent gets its own notice after it", async () => {
    let release!: (sent: boolean) => void;
    const sends: string[] = [];
    const h = host({ notifyOwner: (text) => { sends.push(text); return sends.length === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(true); } });
    const first = aside("_pending_notes.json.corrupt-5");
    h.mark([first]);
    const notice = new PendingNotesNotice(h);
    notice.start();
    await settle();
    const second = aside("_pending_notes.json.corrupt-6");
    h.mark([first, second]);
    notice.tell(); // the store's hook, while the first send is in flight: no second send yet
    await settle();
    expect(sends).toHaveLength(1);
    release(true);
    await settle();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContain(second);
    expect(h.marker()).toBeUndefined();
  });
});
