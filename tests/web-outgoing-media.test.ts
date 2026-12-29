import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_OUTGOING_BYTES, MAX_OUTGOING_FILE_BYTES, migrateOutgoingMedia, OUTGOING_FILE_TYPE, OutgoingMediaError, OutgoingMediaStore, outgoingImagesDir, outgoingMediaDir, outgoingMediaStoreMoving } from "../src/web/outgoing-media.js";
import { WebChannel } from "../src/channels/web.js";
import { WatchBus } from "../src/watch/bus.js";
import type { WebEvent } from "../src/web/protocol.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let root: string;
let store: OutgoingMediaStore;
const isPrivate = (_key: string, path: string) => path.includes("/memory/private/") || path.includes("/data/");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-outgoing-"));
  store = new OutgoingMediaStore(join(root, "store"), { isPrivate });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const write = (name: string, bytes: Buffer | string) => { const path = join(root, name); mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, bytes); return path; };

describe("OutgoingMediaStore", () => {
  it("copies an image at delivery, so it survives its source; history swaps the tag for its id", () => {
    const path = write("gap.png", PNG);
    const { id, type } = store.file("dm:owner", ["req-1", "turn-1"], path);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(type).toBe("image/png");
    unlinkSync(path);
    expect(store.read("dm:owner", id)?.bytes.equals(PNG)).toBe(true);
    const { content } = store.rewrite("dm:owner", ["req-1"], `Here:\nMEDIA:${path}\nSTICKER:"${path}"`);
    expect(content).toBe(`Here:\nMEDIA:web:${id}\nMEDIA:web:${id}`);
    expect(content).not.toContain(path);
  });
  it("an older message (or another turn's tag, or a file_id sticker) becomes `gone`, never the path", () => {
    const path = write("a.png", PNG);
    store.file("dm:owner", ["req-1"], path);
    expect(store.rewrite("dm:owner", ["req-2"], `MEDIA:${path}`).content).toBe("MEDIA:web:gone");
    expect(store.rewrite("dm:owner", [undefined], `MEDIA:${path}`).content).toBe("MEDIA:web:gone");
    expect(store.rewrite("dm:owner", ["req-1"], "STICKER:CAACAgIAAxkBAAE").content).toBe("MEDIA:web:gone");
    expect(store.rewrite("telegram:-1", ["req-1"], `MEDIA:${path}`).content).toBe("MEDIA:web:gone");
  });
  it("refuses private paths (as written and through a symlink), oversized files, and paths that are not there", () => {
    const secret = write("memory/private/diary.png", PNG);
    expect(() => store.file("dm:owner", ["r"], secret)).toThrow(OutgoingMediaError);
    const link = join(root, "innocent.png");
    symlinkSync(secret, link);
    expect(() => store.file("dm:owner", ["r"], link)).toThrow(expect.objectContaining({ code: "private" }));
    const notes = write("memory/private/notes.md", "secret");
    expect(() => store.file("dm:owner", ["r"], notes)).toThrow(expect.objectContaining({ code: "private" }));
    expect(() => store.file("dm:owner", ["r"], write("big.bin", Buffer.alloc(MAX_OUTGOING_FILE_BYTES + 1)))).toThrow(expect.objectContaining({ code: "too_large" }));
    expect(() => store.file("dm:owner", ["r"], join(root, "nope.png"))).toThrow(expect.objectContaining({ code: "missing" }));
    expect(() => store.file("dm:owner", ["r"], "relative.png")).toThrow(OutgoingMediaError);
    expect(() => store.file("dm:owner", ["r"], root)).toThrow(expect.objectContaining({ code: "missing" }));
    // Nothing was filed.
    expect(existsSync(join(root, "store"))).toBe(false);
  });
  it("files any other file (a .md, an SVG or HTML named .png) as a download: its sanitised name and size, never shown as a picture", () => {
    const md = write("pr636 review.md", "# Review\n\nP2: …\n");
    const filed = store.file("dm:owner", ["req-1"], md);
    expect(filed).toEqual({ id: expect.stringMatching(/^[a-f0-9]{32}$/), type: OUTGOING_FILE_TYPE, name: "pr636_review.md", size: Buffer.byteLength("# Review\n\nP2: …\n") });
    expect(store.rewrite("dm:owner", ["req-1"], `The review:\nMEDIA:"${md}"`).content).toBe(`The review:\nMEDIA:web:file:${filed.id}:${filed.size}:pr636_review.md`);
    const read = store.read("dm:owner", filed.id)!;
    expect(read).toMatchObject({ type: OUTGOING_FILE_TYPE, name: "pr636_review.md" });
    expect(read.bytes.toString()).toBe("# Review\n\nP2: …\n");
    // Bytes that only claim to be a picture are a file, whatever the name says.
    for (const fake of [write("x.png", "<svg xmlns='http://www.w3.org/2000/svg'/>"), write("x.jpg", "<html><script>1</script></html>")]) {
      expect(store.file("dm:owner", ["r"], fake).type).toBe(OUTGOING_FILE_TYPE);
    }
    // A picture too big to show inline is still offered, as a download.
    expect(store.file("dm:owner", ["r"], write("huge.png", Buffer.concat([PNG, Buffer.alloc(MAX_OUTGOING_BYTES)])))).toMatchObject({ type: OUTGOING_FILE_TYPE, name: "huge.png" });
    // A file swapped for other bytes of another length is refused on read.
    const name = readdirSync(join(root, "store")).find((entry) => entry.startsWith(filed.id))!;
    writeFileSync(join(root, "store", name), "tampered, longer than before");
    expect(store.read("dm:owner", filed.id)).toBeUndefined();
  });
  it("a delivery on another channel is found again through the record's mediaRef, not through an unrelated turn", () => {
    const path = write("shot.png", PNG);
    const { id } = store.file("dm:owner", ["ref-1"], path);
    expect(store.rewrite("dm:owner", [undefined, undefined, "ref-1"], `MEDIA:${path}`).content).toBe(`MEDIA:web:${id}`);
    expect(store.rewrite("dm:owner", [undefined, undefined, "ref-2"], `MEDIA:${path}`).content).toBe("MEDIA:web:gone");
  });
  it("an id cannot be guessed or bent into reading another file or another session's picture", () => {
    const { id } = store.file("dm:owner", ["r"], write("a.png", PNG));
    expect(store.read("telegram:-1", id)).toBeUndefined();
    expect(store.read("dm:owner", "0".repeat(32))).toBeUndefined();
    for (const bad of ["../index", `${id}/../x`, id.toUpperCase(), `${id}.png`, ""]) expect(store.read("dm:owner", bad)).toBeUndefined();
    // A filed name swapped for a link out of the store is refused.
    const file = readdirSync(join(root, "store")).find((name) => name.startsWith(id))!;
    unlinkSync(join(root, "store", file));
    symlinkSync(write("other.png", PNG), join(root, "store", file));
    expect(store.read("dm:owner", id)).toBeUndefined();
  });
});

describe("OutgoingMediaStore retention", () => {
  const index = () => join(root, "store", "index.jsonl");
  const stored = () => readdirSync(join(root, "store")).filter((name) => /^[a-f0-9]{32}\./.test(name)).sort();
  /** A store as a fresh daemon run has it: its first filing prunes. */
  const run = (retention = { maxAgeMs: 60_000, maxBytes: 1e9 }) => new OutgoingMediaStore(join(root, "store"), { isPrivate, retention });

  it("past its age, an entry leaves the index and its file the disk; history then says gone. A line it cannot read stays", () => {
    const old = write("old.png", PNG);
    const { id } = run().file("dm:owner", ["req-1"], old);
    writeFileSync(index(), readFileSync(index(), "utf8").replace(/"at":\d+/, `"at":${Date.now() - 120_000}`) + "not json\n");
    const fresh = run().file("dm:owner", ["req-2"], write("new.png", PNG));
    expect(stored()).toEqual([`${fresh.id}.png`]);
    expect(readFileSync(index(), "utf8")).not.toContain(id);
    expect(readFileSync(index(), "utf8")).toContain("not json\n");
    expect(run().rewrite("dm:owner", ["req-1"], `MEDIA:${old}`).content).toBe("MEDIA:web:gone");
    expect(run().read("dm:owner", fresh.id)?.bytes.equals(PNG)).toBe(true);
  });

  it("past its byte cap, the oldest go first", () => {
    const ids = [1, 2, 3].map((n) => run({ maxAgeMs: 60_000, maxBytes: PNG.length * 2 }).file("dm:owner", [`req-${n}`], write(`${n}.png`, PNG)).id);
    expect(stored()).toEqual(ids.slice(1).map((id) => `${id}.png`).sort());
  });

  it("removes a stored file no index line names once it is old (a filing killed between its writes), never a recent one", () => {
    mkdirSync(join(root, "store"), { recursive: true });
    const orphan = join(root, "store", `${"a".repeat(32)}.png`);
    const recent = join(root, "store", `${"b".repeat(32)}.png`);
    writeFileSync(orphan, PNG);
    writeFileSync(recent, PNG);
    const hoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    utimesSync(orphan, hoursAgo, hoursAgo);
    const { id } = run().file("dm:owner", ["r"], write("a.png", PNG));
    expect(stored()).toEqual([`${"b".repeat(32)}.png`, `${id}.png`].sort());
  });

  it("ends a torn last index line before filing the next entry", () => {
    const first = run().file("dm:owner", ["req-1"], write("1.png", PNG));
    appendFileSync(index(), '{"id":"torn');
    const second = run().file("dm:owner", ["req-2"], write("2.png", PNG));
    expect(run().lookup("dm:owner", ["req-2"], join(root, "2.png"))?.id).toBe(second.id);
    expect(run().lookup("dm:owner", ["req-1"], join(root, "1.png"))?.id).toBe(first.id);
  });
});

// The store was `memory/outgoing-images/` in the workspace; it is `data/web/outgoing/` in Tomo's home.
describe("the store's move out of the workspace", () => {
  const dirs = () => ({ old: outgoingImagesDir(join(root, "workspace")), now: outgoingMediaDir(join(root, "home")) });
  /** A store as it was before the move, with a picture and a file filed in it. */
  const before = () => {
    const { old } = dirs();
    const was = new OutgoingMediaStore(old);
    const pic = was.file("dm:owner", ["ref-pic"], write("a.png", PNG));
    const doc = was.file("dm:owner", ["ref-doc"], write("report.pdf", "%PDF-1.4 report"));
    return { pic, doc };
  };
  const moved = () => { const { old, now } = dirs(); return new OutgoingMediaStore(now, { legacyDir: old }); };
  const stored = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
  const shows = (s: OutgoingMediaStore, ids: { pic: { id: string }; doc: { id: string } }) => {
    expect(s.read("dm:owner", ids.pic.id)?.bytes.equals(PNG)).toBe(true);
    expect(s.read("dm:owner", ids.doc.id)?.bytes.toString()).toBe("%PDF-1.4 report");
    expect(s.has("dm:owner", ids.doc.id)).toBe(true);
    expect(s.rewrite("dm:owner", ["ref-pic"], `MEDIA:${join(root, "a.png")}`).content).toBe(`MEDIA:web:${ids.pic.id}`);
    expect(s.rewrite("dm:owner", ["ref-doc"], `MEDIA:${join(root, "report.pdf")}`).content).toMatch(new RegExp(`^MEDIA:web:file:${ids.doc.id}:15:report\\.pdf$`));
  };

  it("before it has run, old copies are read where they are, and new ones are filed in the new place", () => {
    const ids = before();
    const s = moved();
    shows(s, ids);
    const fresh = s.file("dm:owner", ["ref-new"], write("b.png", PNG));
    expect(stored(dirs().now)).toEqual([`${fresh.id}.png`, "index.jsonl"].sort());
    expect(s.read("dm:owner", fresh.id)?.bytes.equals(PNG)).toBe(true);
    shows(s, ids);
  });

  it("moves every copy and index line, keeps what was filed in the new place meanwhile, and leaves nothing behind", async () => {
    const ids = before();
    const fresh = moved().file("dm:owner", ["ref-new"], write("b.png", PNG));
    const { old, now } = dirs();
    expect(await migrateOutgoingMedia(old, now)).toBe(2);
    expect(existsSync(old)).toBe(false);
    expect(stored(now)).toEqual([`${ids.pic.id}.png`, `${ids.doc.id}.bin`, `${fresh.id}.png`, "index.jsonl"].sort());
    // Old ids and old records resolve, with or without the old place named; the old lines come first (they are older).
    shows(moved(), ids);
    shows(new OutgoingMediaStore(now), ids);
    expect(new OutgoingMediaStore(now).read("dm:owner", fresh.id)?.bytes.equals(PNG)).toBe(true);
    const lines = readFileSync(join(now, "index.jsonl"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { id: string }).id);
    expect(lines).toEqual([ids.pic.id, ids.doc.id, fresh.id]);
    // Again: nothing to do.
    expect(await migrateOutgoingMedia(old, now)).toBeUndefined();
  });

  it("stopped at any point, it loses nothing and the next run finishes it", async () => {
    // After the copies, before the index: the files are in both places, the lines only in the old one.
    let ids = before();
    let { old, now } = dirs();
    mkdirSync(now, { recursive: true });
    writeFileSync(join(now, `${ids.pic.id}.png`), PNG);
    // A copy cut short never has a store name, and one left from a killed run is written again.
    writeFileSync(join(now, `${ids.doc.id}.bin.migrating`), "%PDF-1.4 rep");
    shows(moved(), ids);
    expect(await migrateOutgoingMedia(old, now)).toBe(2);
    shows(new OutgoingMediaStore(now), ids);
    expect(stored(now)).toEqual([`${ids.pic.id}.png`, `${ids.doc.id}.bin`, "index.jsonl"].sort());
    expect(existsSync(old)).toBe(false);

    // After the index, before the old files went: both places whole. No line is added twice.
    rmSync(join(root, "home"), { recursive: true, force: true });
    ids = before();
    ({ old, now } = dirs());
    const keep = join(root, "kept");
    mkdirSync(keep);
    for (const name of stored(old)) writeFileSync(join(keep, name), readFileSync(join(old, name)));
    await migrateOutgoingMedia(old, now);
    mkdirSync(old, { recursive: true });
    for (const name of stored(keep)) writeFileSync(join(old, name), readFileSync(join(keep, name)));
    shows(moved(), ids);
    expect(await migrateOutgoingMedia(old, now)).toBe(2);
    expect(readFileSync(join(now, "index.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
    expect(existsSync(old)).toBe(false);
    shows(new OutgoingMediaStore(now), ids);

    // Part of the old files already gone (stopped while removing them): the rest follow.
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, `${ids.doc.id}.bin`), readFileSync(join(keep, `${ids.doc.id}.bin`)));
    expect(await migrateOutgoingMedia(old, now)).toBe(1);
    expect(existsSync(old)).toBe(false);
    shows(new OutgoingMediaStore(now), ids);
  });

  it("resume the move while new attachments are being filed: no copy is lost", async () => {
    // What a start that stopped after its copies and before the index leaves, found again hours later: every
    // copy in the new place, older than the orphan age, with no line there. Meanwhile the daemon files new
    // attachments, and the first filing of a start prunes.
    for (let round = 0; round < 10; round++) {
      rmSync(join(root, "workspace"), { recursive: true, force: true });
      rmSync(join(root, "home"), { recursive: true, force: true });
      const { old, now } = dirs();
      const was = new OutgoingMediaStore(old);
      const filed = Array.from({ length: 30 }, (_, i) => ({ ref: `ref-${i}`, path: write(`old-${i}.bin`, `copy ${i} of round ${round}`), ...was.file("dm:owner", [`ref-${i}`], write(`old-${i}.bin`, `copy ${i} of round ${round}`)) }));
      mkdirSync(now, { recursive: true });
      const hoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      for (const name of stored(old).filter((n) => n !== "index.jsonl")) {
        writeFileSync(join(now, name), readFileSync(join(old, name)));
        utimesSync(join(now, name), hoursAgo, hoursAgo);
      }
      const fresh: Array<{ id: string; ref: string }> = [];
      const move = migrateOutgoingMedia(old, now);
      let done = false;
      void move.finally(() => { done = true; });
      // The first filing comes at a different point of the move each round: before it has looked at a copy,
      // or after it has found some, or all, of them in place.
      for (let tick = 0; tick < round * 12 && !done; tick++) await new Promise((resolve) => setImmediate(resolve));
      // Each filing from a store that has not pruned yet, as the daemon's two stores are at a start.
      for (let i = 0; !done || i < 5; i++) {
        const ref = `new-${i}`;
        fresh.push({ ref, id: moved().file("dm:owner", [ref], write(`new-${i}.bin`, `new ${i}`)).id });
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await move, `round ${round}`).toBe(30);
      const s = new OutgoingMediaStore(now);
      for (const [i, f] of filed.entries()) {
        expect(s.read("dm:owner", f.id)?.bytes.toString(), `round ${round}, copy ${i}`).toBe(`copy ${i} of round ${round}`);
        expect(s.rewrite("dm:owner", [f.ref], `MEDIA:${f.path}`).content).toContain(f.id);
      }
      for (const f of fresh) expect(s.has("dm:owner", f.id), `round ${round}, ${f.ref}`).toBe(true);
      expect(existsSync(old)).toBe(false);
      // Once the move is over, the sweep is back: an unindexed old file goes with the next start's first filing.
      const stray = join(now, `${"c".repeat(32)}.bin`);
      writeFileSync(stray, "stray");
      utimesSync(stray, hoursAgo, hoursAgo);
      moved().file("dm:owner", ["after"], write("after.bin", "after"));
      expect(existsSync(stray)).toBe(false);
    }
  }, 120_000);

  /** A store as it was before the move, with `n` files filed in it; `last` is the one the move removes last. */
  const many = (n: number) => {
    const { old, now } = dirs();
    const was = new OutgoingMediaStore(old);
    const src = write("many.txt", "hello");
    const ids = Array.from({ length: n }, (_, i) => was.file("dm:owner", [`ref-${i}`], src).id);
    const last = stored(old).filter((name) => name !== "index.jsonl").at(-1)!;
    return { old, now, src, ids, last };
  };
  /** Looks once a turn of the event loop, so it sees a state the move is soon past. By time, not turns: the copies are synced to a disk that may be busy. */
  const tickUntil = async (ready: () => boolean) => {
    for (const end = Date.now() + 20_000; !ready();) {
      if (Date.now() > end) throw new Error("the move never got there");
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const reset = () => { rmSync(join(root, "workspace"), { recursive: true, force: true }); rmSync(join(root, "home"), { recursive: true, force: true }); };

  it("a copy that leaves the new place once the index is merged keeps its old file, which is still read; the next run moves it", async () => {
    for (let round = 0; round < 10; round++) {
      reset();
      const { old, now, ids, last } = many(30);
      const move = migrateOutgoingMedia(old, now);
      // The merged index is there: every copy was in place, and the old files are about to go, this one last.
      await tickUntil(() => existsSync(join(now, "index.jsonl")));
      rmSync(join(now, last));
      expect(await move, `round ${round}`).toBe(29);
      expect(stored(old)).toEqual([last, "index.jsonl"].sort());
      const s = moved();
      expect(ids.filter((id) => !s.read("dm:owner", id)), `round ${round}`).toEqual([]);
      expect(await migrateOutgoingMedia(old, now)).toBe(1);
      expect(existsSync(old)).toBe(false);
      const after = new OutgoingMediaStore(now);
      expect(ids.filter((id) => !after.read("dm:owner", id))).toEqual([]);
    }
  }, 60_000);

  it("a copy pruned for its age during the move takes its old file with it; every other copy stays", async () => {
    for (let round = 0; round < 3; round++) {
      reset();
      const { old, now, src, ids, last } = many(30);
      const aged = last.split(".")[0]!;
      // Older than the store keeps: the first filing in the new place prunes its line and its copy there.
      const index = join(old, "index.jsonl");
      writeFileSync(index, readFileSync(index, "utf8").trim().split("\n").map((line) => {
        const entry = JSON.parse(line) as { id: string; at: number };
        if (entry.id === aged) entry.at = Date.now() - 91 * 24 * 60 * 60 * 1000;
        return JSON.stringify(entry);
      }).join("\n") + "\n");
      const move = migrateOutgoingMedia(old, now);
      await tickUntil(() => existsSync(join(now, "index.jsonl")));
      const fresh = moved().file("dm:owner", ["new"], src);
      expect(existsSync(join(now, last)), `round ${round}`).toBe(false);
      expect(await move, `round ${round}`).toBe(29);
      // Nothing names it any more: its old file is gone too, and the move is over.
      expect(existsSync(old)).toBe(false);
      const s = new OutgoingMediaStore(now);
      expect(ids.filter((id) => !s.read("dm:owner", id)), `round ${round}`).toEqual([aged]);
      expect(s.has("dm:owner", fresh.id)).toBe(true);
    }
  }, 60_000);

  it("the daemon's store starts the move when there is an old place, and makes nothing when there is none", async () => {
    const at = { tomoHome: join(root, "home"), workspaceDir: join(root, "workspace") };
    const { old, now } = dirs();
    outgoingMediaStoreMoving(at, { isPrivate: () => false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(now)).toBe(false);
    const ids = before();
    shows(outgoingMediaStoreMoving(at, { isPrivate: () => false }), ids);
    await vi.waitFor(() => expect(existsSync(old)).toBe(false), 5_000);
    shows(new OutgoingMediaStore(now), ids);
  });

  it("a copy that cannot be moved leaves the old place whole and read, for the next start", async () => {
    const ids = before();
    const { old, now } = dirs();
    // Something in the way of the new copy that is not a file: it cannot be read back or replaced.
    mkdirSync(join(now, `${ids.doc.id}.bin`), { recursive: true });
    expect(await migrateOutgoingMedia(old, now)).toBe(1);
    expect(stored(old)).toEqual([`${ids.pic.id}.png`, `${ids.doc.id}.bin`, "index.jsonl"].sort());
    shows(moved(), ids);
    rmSync(join(now, `${ids.doc.id}.bin`), { recursive: true });
    expect(await migrateOutgoingMedia(old, now)).toBe(2);
    expect(existsSync(old)).toBe(false);
    shows(new OutgoingMediaStore(now), ids);
  });

  it("takes only the store's own files, and follows no link where the old store was", async () => {
    const ids = before();
    const { old, now } = dirs();
    writeFileSync(join(old, "notes.md"), "not the store's");
    symlinkSync(write("memory/private/diary.png", PNG), join(old, `${"b".repeat(32)}.png`));
    await migrateOutgoingMedia(old, now);
    expect(stored(now)).toEqual([`${ids.pic.id}.png`, `${ids.doc.id}.bin`, "index.jsonl"].sort());
    // What is not the store's stays where it was, and so does its folder.
    expect(stored(old)).toEqual([`${"b".repeat(32)}.png`, "notes.md"]);
    // A link in place of the whole old store is not a store.
    rmSync(old, { recursive: true });
    symlinkSync(join(root, "memory", "private"), old);
    expect(await migrateOutgoingMedia(old, join(root, "elsewhere"))).toBeUndefined();
    expect(existsSync(join(root, "elsewhere"))).toBe(false);
  });
});

describe("the web outlet files pictures instead of failing the request", () => {
  const setup = (outgoingMedia?: OutgoingMediaStore) => {
    const channel = new WebChannel({ name: "owner", telegram: ["test-owner"], imessage: [] }, new WatchBus(), { outgoingMedia });
    channel.onMessage(vi.fn(async () => true));
    const events: WebEvent[] = [];
    channel.events.subscribe(({ event }) => events.push(event));
    return { channel, events };
  };
  it("a MEDIA picture becomes a block with its id; a refused one fails only that piece", async () => {
    const { channel, events } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "show me" });
    await channel.send({ chatId: requestId, text: "the gap", photo: write("gap.png", PNG) });
    const block = events.find((e): e is Extract<WebEvent, { type: "block" }> => e.type === "block")!;
    expect(block.text).toBe("the gap");
    expect(block.images).toHaveLength(1);
    expect(JSON.stringify(block)).not.toContain("gap.png");
    await expect(channel.send({ chatId: requestId, text: "", photo: write("memory/private/p.png", PNG) })).rejects.toThrow(/refused: private/);
    expect(channel.request(requestId).state).not.toBe("failed");
    await channel.stop();
  });
  it("a non-image MEDIA file (a .md) is delivered: the block carries it as a file card, by id, never its path", async () => {
    const { channel, events } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "send me the review" });
    const md = write("tmp/pr636-review.md", "# Review\n");
    await channel.send({ chatId: requestId, text: "here", photo: md });
    const block = events.find((e): e is Extract<WebEvent, { type: "block" }> => e.type === "block")!;
    expect(block.images).toBeUndefined();
    expect(block.files).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "pr636-review.md", size: 9 }]);
    expect(JSON.stringify(block)).not.toContain(root);
    expect(store.read("dm:owner", block.files![0].id)?.bytes.toString()).toBe("# Review\n");
    await channel.stop();
  });
  it("shows a sticker that is a path, keeps only the caption of one that is a file id, and sends nothing for nothing", async () => {
    const { channel, events } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "a sticker" });
    await channel.send({ chatId: requestId, text: "", sticker: write("stickers/s.png", PNG) });
    await channel.send({ chatId: requestId, text: "caption", sticker: "CAACAgIAAxkBAAE" });
    await channel.send({ chatId: requestId, text: "" });
    const blocks = events.filter((e): e is Extract<WebEvent, { type: "block" }> => e.type === "block");
    expect(blocks.map((b) => [b.text, b.images?.length ?? 0, b.files?.length ?? 0])).toEqual([["", 1, 0], ["caption", 0, 0]]);
    await channel.stop();
  });
  it("refuses a picture without the outgoing store, passes on a filing error that is not a refusal, and names an unnamed file", async () => {
    const bare = setup();
    const first = randomUUID();
    await bare.channel.receive({ requestId: first, text: "show me" });
    await expect(bare.channel.send({ chatId: first, text: "x", photo: write("a.png", PNG) })).rejects.toThrow("Web attachments are not supported");
    await bare.channel.stop();

    const { channel, events } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "show me" });
    const file = vi.spyOn(store, "file").mockImplementationOnce(() => { throw new Error("disk on fire"); });
    await expect(channel.send({ chatId: requestId, text: "x", photo: write("b.png", PNG) })).rejects.toThrow("disk on fire");
    file.mockImplementationOnce(() => ({ id: "f".repeat(32), type: OUTGOING_FILE_TYPE }));
    await channel.send({ chatId: requestId, text: "", photo: write("c.bin", "c") });
    const block = events.find((e): e is Extract<WebEvent, { type: "block" }> => e.type === "block")!;
    expect(block.files).toEqual([{ id: "f".repeat(32), name: "file", size: 0 }]);
    await channel.stop();
  });
  it("fails the request when a block cannot be published", async () => {
    const { channel } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "hi" });
    const publish = channel.events.publish.bind(channel.events);
    vi.spyOn(channel.events, "publish").mockImplementation((event) => { if (event.type === "block") throw new Error("frame too large"); return publish(event); });
    await expect(channel.send({ chatId: requestId, text: "hello" })).rejects.toThrow("frame too large");
    expect(channel.request(requestId).state).toBe("failed");
    await channel.stop();
  });
  it("a voice reply is an audio file in the reply, shown by id", async () => {
    const { channel, events } = setup(store);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "[Voice message …]" });
    // Under data/ like production (~/.tomo/data/voice-replies): barred for a
    // model-named MEDIA: path, delivered for Tomo's own spoken reply.
    await channel.sendVoice(requestId, write("data/voice-replies/tomo-voice-1.m4a", "m4a bytes"));
    const block = events.find((e): e is Extract<WebEvent, { type: "block" }> => e.type === "block")!;
    expect(block.text).toBe("");
    expect(block.files).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "tomo-voice-1.m4a", size: 9 }]);
    await channel.stop();
  });
  it("a spoken reply sent on another channel is mirrored from data/ as harness-made, and its quoted record resolves", async () => {
    const { channel } = setup(store);
    const audio = write("data/voice replies/tomo-voice-2.m4a", "m4a bytes");
    // Not yet mirrored: gone. (The web chat's own send of it is filed as harness-made: "a voice reply is an audio file".)
    expect(store.rewrite("dm:owner", ["ref-v"], `MEDIA:"${audio}"`).content).toBe("MEDIA:web:gone");
    channel.mirrorMedia("dm:owner", "ref-v", audio, { harnessMade: true });
    expect(store.rewrite("dm:owner", ["ref-v"], `MEDIA:"${audio}"`).content).toMatch(/^MEDIA:web:file:[a-f0-9]{32}:9:tomo-voice-2\.m4a$/);
    await channel.stop();
  });
  it("mirrorMedia files another channel's delivery for the owner's DM only, under its ref; what was delivered is not judged again, what the web chat sends is", async () => {
    const { channel } = setup(store);
    const shot = write("tmp/after.png", PNG);
    channel.mirrorMedia("dm:owner", "ref-1", shot);
    expect(store.rewrite("dm:owner", [undefined, undefined, "ref-1"], `MEDIA:${shot}`).content).toMatch(/^MEDIA:web:[a-f0-9]{32}$/);
    channel.mirrorMedia("telegram:-1", "ref-2", shot);
    expect(store.rewrite("telegram:-1", ["ref-2"], `MEDIA:${shot}`).content).toBe("MEDIA:web:gone");
    // A path the store's own check refuses. In the web chat, filing the copy is the send: refused, nothing filed.
    const secret = write("memory/private/p.png", PNG);
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "show me" });
    await expect(channel.send({ chatId: requestId, text: "", photo: secret })).rejects.toThrow(/refused: private/);
    expect(store.rewrite("dm:owner", [requestId], `MEDIA:${secret}`).content).toBe("MEDIA:web:gone");
    const copies = () => readdirSync(join(root, "store")).filter((name) => name !== "index.jsonl").length;
    const before = copies();
    // Delivered on another channel (the check was before that send): the copy is of what went out.
    expect(() => channel.mirrorMedia("dm:owner", "ref-3", secret)).not.toThrow();
    expect(store.rewrite("dm:owner", ["ref-3"], `MEDIA:${secret}`).content).toMatch(/^MEDIA:web:[a-f0-9]{32}$/);
    expect(copies()).toBe(before + 1);
    // Still the owner's DM only, and still a real file: one that is not there is logged by its reason and shows as gone.
    channel.mirrorMedia("telegram:-1", "ref-4", secret);
    expect(copies()).toBe(before + 1);
    channel.mirrorMedia("dm:owner", "ref-5", join(root, "tmp", "never-there.pdf"));
    expect(store.rewrite("dm:owner", ["ref-5"], `MEDIA:${join(root, "tmp", "never-there.pdf")}`).content).toBe("MEDIA:web:gone");
    await channel.stop();
  });
});
