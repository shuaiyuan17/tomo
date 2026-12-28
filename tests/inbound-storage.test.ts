import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertRoom, clearPartialFiles, cloneFile, DEFAULT_STORAGE_POLICY, diskSpaceAt, SMALL_FILE_BYTES, storeIncomingFile, storeLocalFile, streamToNewFile, type InboundStoragePolicy } from "../src/channels/inbound-storage.js";
import { formatFileMarker } from "../src/channels/fileStore.js";

const GIB = 1024 ** 3;
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tomo-inbound-storage-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const policy = (over: Partial<InboundStoragePolicy["owner"]> = {}, free = 1e12): InboundStoragePolicy => {
  const limits = { maxFileBytes: 100, reserveBytes: 1000, reserveShare: 1, ...over };
  return { owner: limits, group: limits, disk: async () => ({ freeBytes: free, totalBytes: 2e12 }) };
};
const meta = { sessionKey: "imessage_x", filename: "clip.mov", timestamp: new Date(2026, 11, 15, 10, 11, 12) };
const left = () => (existsSync(join(root, "memory")) ? readdirSync(join(root, "memory"), { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name) : []);
const noClone = async () => false;

describe("storeLocalFile", () => {
  it.each([["a clone", undefined], ["a copy", noClone]])("keeps the bytes as a plain data file under a free name, by %s", async (_how, clone) => {
    const source = join(root, "source");
    writeFileSync(source, "video bytes", { mode: 0o755 });
    const first = await storeLocalFile(source, "video/quicktime", meta, root, { group: false, policy: policy(), clone });
    const second = await storeLocalFile(source, "video/quicktime", meta, root, { group: false, policy: policy(), clone });
    if (first.status !== "saved" || second.status !== "saved") throw new Error("not saved");
    expect(first.byteSize).toBe(11);
    expect(readFileSync(first.savedPath, "utf8")).toBe("video bytes");
    expect(left().sort()).toEqual(["101112_imessage_x_clip-1.mov", "101112_imessage_x_clip.mov"]);
    const st = lstatSync(first.savedPath);
    expect(st.mode & 0o111).toBe(0);
    expect(st.nlink).toBe(1); // the web page refuses a hard-linked file
    writeFileSync(source, "changed");
    expect(readFileSync(first.savedPath, "utf8")).toBe("video bytes");
  });

  it("stores what a link points at, never the link, and nothing that is not a file", async () => {
    writeFileSync(join(root, "real"), "bytes");
    symlinkSync(join(root, "real"), join(root, "link"));
    for (const clone of [undefined, noClone]) {
      const result = await storeLocalFile(join(root, "link"), undefined, meta, root, { group: false, policy: policy(), clone });
      if (result.status !== "saved") throw new Error(result.status);
      expect(lstatSync(result.savedPath).isFile()).toBe(true);
      expect(readFileSync(result.savedPath, "utf8")).toBe("bytes");
    }
    mkdirSync(join(root, "folder"));
    expect((await storeLocalFile(join(root, "folder"), undefined, meta, root, { group: false, policy: policy() })).status).toBe("save-failed");
    expect((await storeLocalFile(join(root, "absent"), undefined, meta, root, { group: false, policy: policy() })).status).toBe("save-failed");
    expect(left()).toHaveLength(2);
  });

  it("leaves nothing behind when refused or cancelled", async () => {
    const source = join(root, "source");
    writeFileSync(source, "x".repeat(101));
    const options = { group: false, clone: noClone };
    expect(await storeLocalFile(source, undefined, meta, root, { ...options, policy: policy() })).toEqual({ status: "too-large", limitBytes: 100 });
    expect(await storeLocalFile(source, undefined, meta, root, { ...options, policy: policy({ maxFileBytes: 200 }, 150) })).toEqual({ status: "no-space", freeBytes: 150 });
    expect((await storeLocalFile(source, undefined, meta, root, { ...options, policy: policy({ maxFileBytes: 200 }), cancelled: () => true })).status).toBe("save-failed");
    // A clone that came out larger than what was measured (the source grew).
    const grown = async (_from: string, to: string) => { writeFileSync(to, "x".repeat(300)); return true; };
    expect((await storeLocalFile(source, undefined, meta, root, { group: false, clone: grown, policy: policy({ maxFileBytes: 200 }) })).status).toBe("too-large");
    expect(left()).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("clones on APFS, and only there", async () => {
    const source = join(root, "source");
    writeFileSync(source, "x");
    const apfs = (await import("node:fs")).statfsSync(root).type === 0x1a;
    expect(await cloneFile(source, join(root, "dest"))).toBe(apfs);
    expect(existsSync(join(root, "dest"))).toBe(apfs);
  });
});

describe("the default limits", () => {
  it("keep a file past a chat attachment's size, from the owner and from a group", async () => {
    // Sparse, and so is the stand-in clone: 40 MB on paper, nothing written.
    const source = join(root, "long.mov");
    writeFileSync(source, "");
    truncateSync(source, 40 * 1024 ** 2);
    const roomy: InboundStoragePolicy = { ...DEFAULT_STORAGE_POLICY, disk: async () => ({ freeBytes: 1e12, totalBytes: 2e12 }) };
    const sparseClone = async (_from: string, to: string) => { writeFileSync(to, ""); truncateSync(to, 40 * 1024 ** 2); return true; };
    for (const group of [false, true]) {
      const result = await storeLocalFile(source, "video/quicktime", { ...meta, sessionKey: group ? "imessage_g" : "imessage_x" }, root, { group, policy: roomy, clone: sparseClone });
      expect(result, group ? "group" : "owner").toMatchObject({ status: "saved", byteSize: 40 * 1024 ** 2 });
    }
  });
});

describe("while a file is being stored", () => {
  it("it has no name among the stored ones until it is whole, and a killed process's remains go later", async () => {
    const source = join(root, "source");
    writeFileSync(source, "video bytes");
    const partials = join(root, "memory", "incoming-files", ".partial");
    mkdirSync(partials, { recursive: true });
    writeFileSync(join(partials, "dead.part"), "half");
    let during: string[] = [];
    const clone = async (_from: string, to: string) => { during = left(); writeFileSync(to, "video bytes"); return true; };
    expect((await storeLocalFile(source, undefined, meta, root, { group: false, policy: policy(), clone })).status).toBe("saved");
    expect(during).toEqual(["dead.part"]);
    await clearPartialFiles(root);
    await clearPartialFiles(root); // nothing there is fine
    expect(left()).toEqual(["101112_imessage_x_clip.mov"]);
  });

  it("files stored at the same time share one day's allowance", async () => {
    const source = join(root, "source");
    writeFileSync(source, "x".repeat(60));
    const options = { group: true, policy: policy({ maxDayBytes: 100 }), clone: noClone };
    const results = await Promise.all([1, 2, 3].map(() => storeLocalFile(source, undefined, meta, root, options)));
    expect(results.filter((result) => result.status === "saved").length).toBeLessThanOrEqual(1);
    expect(results.some((result) => result.status === "over-day-limit")).toBe(true);
    if (!left().length) expect((await storeLocalFile(source, undefined, meta, root, options)).status).toBe("saved");
    expect((await storeLocalFile(source, undefined, meta, root, options)).status).toBe("over-day-limit");
  });
});

describe("streamToNewFile", () => {
  beforeEach(() => mkdirSync(join(root, "memory")));
  it("counts as it writes: stops at the limit without reading the rest, and removes the half file", async () => {
    let pulled = 0;
    const source = (async function* () { for (; pulled < 1000; pulled++) yield Buffer.alloc(10); })();
    await expect(streamToNewFile(join(root, "memory", "f"), source, { maxBytes: 55 })).rejects.toMatchObject({ reason: "too-large" });
    expect(pulled).toBeLessThan(10);
    expect(left()).toEqual([]);
  });

  it("looks at the free space again while writing, and removes the half file when it runs short", async () => {
    const checkRoom = vi.fn(async () => { if (checkRoom.mock.calls.length > 2) throw new Error("full"); });
    const chunk = Buffer.alloc(16 * 1024 * 1024);
    const source = (async function* () { for (let i = 0; i < 10; i++) yield chunk; })();
    await expect(streamToNewFile(join(root, "memory", "f"), source, { maxBytes: GIB, checkRoom })).rejects.toThrow("full");
    expect(left()).toEqual([]);
  });
});

describe("the space kept free", () => {
  const { owner, group } = DEFAULT_STORAGE_POLICY;
  const room = (bytes: number, freeGiB: number | null, limits = owner, totalGiB = 228) =>
    assertRoom("/x", bytes, limits, async () => (freeGiB === null ? null : { freeBytes: freeGiB * GIB, totalBytes: totalGiB * GIB })).then(() => true, () => false);

  it("a large file never takes the disk under the reserve; a group's reserve is larger", async () => {
    expect(await room(2 * GIB, 12.5)).toBe(true);
    expect(await room(2 * GIB, 11.5)).toBe(false);
    expect(await room(0.5 * GIB, 12.5, group)).toBe(false);
    expect(await room(0.5 * GIB, 21, group)).toBe(true);
  });
  it("a small file goes on working on a disk that is rather full, until it is nearly out", async () => {
    expect(await room(1024, 5)).toBe(true);
    expect(await room(1024, 0.9)).toBe(false);
  });
  it("a small disk keeps a share free instead", async () => {
    expect(await room(SMALL_FILE_BYTES + 1, 2, owner, 20)).toBe(true);
    expect(await room(SMALL_FILE_BYTES + 1, 0.9, owner, 20)).toBe(false);
  });
  it("free space that cannot be read stops a large file, not a small one", async () => {
    expect(await room(SMALL_FILE_BYTES + 1, null)).toBe(false);
    expect(await room(10, null)).toBe(true);
  });
  it("reads the disk a folder will be on before the folder exists", async () => {
    expect((await diskSpaceAt(join(root, "not", "yet")))?.totalBytes).toBe((await diskSpaceAt(dirname(root)))?.totalBytes);
  });
});

describe("formatFileMarker for a video", () => {
  const video = { filename: "a.mov", mimeType: "video/quicktime", byteSize: 5, savedPath: "/p/a.mov", status: "saved" as const };
  it("says how to look inside one, or that this machine cannot", () => {
    expect(formatFileMarker([video], () => "/usr/bin/ffmpeg")).toContain("extract frames with ffmpeg");
    expect(formatFileMarker([video], () => null)).toContain("ffmpeg is not installed on this machine");
    expect(formatFileMarker([{ ...video, mimeType: "application/zip" }], () => null)).not.toContain("ffmpeg");
    expect(formatFileMarker([{ ...video, savedPath: undefined, status: "downloading" }], () => null)).not.toContain("ffmpeg");
  });
});

describe("storeIncomingFile", () => {
  const chunks = async function* (n: number) { for (let i = 0; i < n; i++) yield Buffer.alloc(10); };
  it("holds the day's share for the most a download may be, and cuts off one that is more", async () => {
    const options = { group: true, policy: policy({ maxDayBytes: 50 }) };
    const both = await Promise.all([30, 30].map((atMost) => storeIncomingFile(chunks(3), atMost, "video/mp4", meta, root, options)));
    expect(both.map((result) => result.status).sort()).toEqual(["over-day-limit", "saved"]);
    expect(await storeIncomingFile(chunks(3), 20, "video/mp4", meta, root, options)).toEqual({ status: "too-large", limitBytes: 20 });
    expect(left()).toHaveLength(1);
  });
});
