import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { pruneTools } from "../src/lcm/prune-tools.js";
import { log } from "../src/logger.js";
import { SessionStore } from "../src/sessions/store.js";
import { WebData } from "../src/web/data.js";
import { imageSize, sniffImageType } from "../src/web/image-type.js";
import { webSessionId } from "../src/web/owner.js";
import type { SessionTools } from "../src/web/protocol.js";
import { ToolImages, toolImagesDir, type ToolImagesOptions } from "../src/web/tool-images.js";
import { solidPng } from "./helpers/png.js";

const OWNER = "dm:owner", GROUP = "telegram:-100";
let home: string;
let images: ToolImages;
let data: WebData;
const roomy = async () => 1e12;
const store = (options: ToolImagesOptions = {}) => new ToolImages(dir(), { freeBytes: roomy, ...options });
const dir = () => toolImagesDir(home);
const image = (bytes: Buffer, type = "image/png") => ({ type: "image", source: { type: "base64", media_type: type, data: bytes.toString("base64") } });
const files = () => readdirSync(dir()).filter((name) => name !== "index.jsonl");
const result = (page: SessionTools, id: string) => {
  const item = page.items.find((one) => one.kind === "result" && one.toolUseId === id);
  if (item?.kind !== "result") throw new Error(`no result ${id}`);
  return item;
};

/** A Read as the CLI records it, its picture handed to the daemon as the session does. */
const lines = new Map<string, string>();
function read(key: string, id: string, path: string, bytes: Buffer, filed = true, at = Date.now() - 60_000): void {
  const line = (type: string, content: unknown) => JSON.stringify({ type, uuid: `${id}-${type}`, isSidechain: false, timestamp: new Date(at).toISOString(), message: { role: type, content } }) + "\n";
  const content = [image(bytes)];
  const text = (lines.get(key) ?? "") + line("assistant", [{ type: "tool_use", id, name: "Read", input: { file_path: path } }])
    + line("user", [{ type: "tool_result", tool_use_id: id, content }]);
  lines.set(key, text);
  writeFileSync(join(home, "sdk", `${sdk(key)}.jsonl`), text);
  if (filed) images.file(key, id, content);
}
const sdk = (key: string) => key === OWNER ? "sdk-owner" : "sdk-group";
const tools = async (key: string) => { await images.settled(); return data.tools(webSessionId(key), { from: 0 }); };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tomo-tool-images-"));
  lines.clear();
  for (const name of ["sessions", "sdk", "workspace"]) mkdirSync(join(home, name));
  const sessions = new SessionStore(join(home, "sessions"), 20, join(home, "sdk"), { dbPath: join(home, "tomo.db") });
  sessions.setSdkSessionId(OWNER, sdk(OWNER));
  sessions.setSdkSessionId(GROUP, sdk(GROUP));
  images = store();
  data = new WebData({ sessionsDir: join(home, "sessions"), sdkSessionsDir: join(home, "sdk"), workspaceDir: join(home, "workspace"), tomoHome: home,
    owner: { name: "owner", channels: { telegram: "1" } } as never });
});
afterEach(() => { vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });

describe("a tool's picture beside its call", () => {
  it("is the one that was read, whatever its file holds since, with its size", async () => {
    const path = join(home, "shot.png");
    const first = solidPng(40, 20, [255, 0, 0]), second = solidPng(30, 60, [0, 0, 255]);
    writeFileSync(path, first);
    read(OWNER, "r1", path, first);
    writeFileSync(path, second);
    read(OWNER, "r2", path, second);
    rmSync(path);
    const page = await tools(OWNER);
    const [one] = result(page, "r1").pictures!, [two] = result(page, "r2").pictures!;
    expect([one, two]).toMatchObject([{ width: 40, height: 20 }, { width: 30, height: 60 }]);
    expect(data.toolImage(webSessionId(OWNER), one!.id)).toEqual({ type: "image/png", bytes: first });
    expect(data.toolImage(webSessionId(OWNER), two!.id)).toEqual({ type: "image/png", bytes: second });
  });

  it("is still there once pruning took it out of the transcript, in place of the pruned note", async () => {
    const bytes = solidPng(400, 300);
    read(OWNER, "r1", "/tmp/a.png", bytes);
    const before = result(await tools(OWNER), "r1");
    expect(pruneTools({ sdkSessionId: sdk(OWNER), sdkSessionsDir: join(home, "sdk"), minSize: 10 }).pruned).toHaveLength(1);
    const transcript = readFileSync(join(home, "sdk", `${sdk(OWNER)}.jsonl`), "utf8");
    expect(transcript).toContain("[pruned — ");
    expect(transcript).not.toContain("base64");
    const after = result(await tools(OWNER), "r1");
    expect(after).toMatchObject({ output: "", pictures: before.pictures });
    expect(data.toolImage(webSessionId(OWNER), after.pictures![0]!.id).bytes.equals(bytes)).toBe(true);
  });

  it("an old call whose picture was never kept stays as it was", async () => {
    read(OWNER, "r1", "/tmp/a.png", solidPng(40, 20), false);
    expect(result(await tools(OWNER), "r1")).toMatchObject({ output: "", images: 1 });
    expect(result(await tools(OWNER), "r1")).not.toHaveProperty("pictures");
    pruneTools({ sdkSessionId: sdk(OWNER), sdkSessionsDir: join(home, "sdk"), minSize: 10 });
    const pruned = result(await tools(OWNER), "r1");
    expect(pruned.output).toContain("[pruned — ");
    expect(pruned).not.toHaveProperty("pictures");
  });

  it("goes with what the step may show: a group's call that reached private memory names no picture, before or after a prune", async () => {
    read(GROUP, "open", "/tmp/a.png", solidPng(40, 20));
    read(GROUP, "secret", join(home, "workspace", "memory", "private", "id.png"), solidPng(41, 20));
    await images.settled();
    const secret = images.of(GROUP, "secret")[0]!.id;
    for (const pruned of [false, true]) {
      if (pruned) pruneTools({ sdkSessionId: sdk(GROUP), sdkSessionsDir: join(home, "sdk"), minSize: 10 });
      const page = await tools(GROUP);
      expect(result(page, "open").pictures).toHaveLength(1);
      expect(result(page, "secret")).not.toHaveProperty("pictures");
      expect(JSON.stringify(page)).not.toContain(secret);
    }
    // The owner's own chat shows its private reads whole, pictures too.
    read(OWNER, "mine", join(home, "workspace", "memory", "private", "id.png"), solidPng(41, 20));
    expect(result(await tools(OWNER), "mine").pictures).toHaveLength(1);
  });

  it("is served to its own conversation only: not to a group, nor by an id from elsewhere", async () => {
    images.file(OWNER, "r1", [image(solidPng(40, 20))]);
    await images.settled();
    const { id } = images.of(OWNER, "r1")[0]!;
    const refused = expect.objectContaining({ status: 404 });
    expect(() => data.toolImage(webSessionId(GROUP), id)).toThrow(refused);
    expect(() => data.toolImage(webSessionId("task:s1"), id)).toThrow(refused);
    expect(() => data.toolImage(webSessionId(OWNER), "0".repeat(32))).toThrow(refused);
    expect(() => data.toolImage(webSessionId(OWNER), "../index")).toThrow(refused);
    expect(images.of(GROUP, "r1")).toEqual([]);
  });
});

describe("keeping tools' pictures", () => {
  it("keeps every picture of a result, in order, private to this user; not what only claims to be one", async () => {
    images.file(OWNER, "r1", [{ type: "text", text: "Two shots" }, image(solidPng(10, 20)), image(Buffer.from("<svg/>")), image(solidPng(30, 20))]);
    await images.settled();
    expect(images.of(OWNER, "r1").map(({ width }) => width)).toEqual([10, 30]);
    expect(statSync(dir()).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(dir())) expect(statSync(join(dir(), name)).mode & 0o777).toBe(0o600);
    for (const content of [undefined, "text", [null], [{ type: "image" }], [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }]]) images.file(OWNER, "r2", content);
    await images.settled();
    expect(images.of(OWNER, "r2")).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("puts a smaller copy of the same shape in a large one's place", async () => {
    // Noise, so the PNG is large.
    const width = 2000, height = 1000, plain = solidPng(width, height);
    const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.alloc(1), randomBytes(width * 3)])));
    const at = plain.indexOf("IDAT") - 4;
    const body = deflateSync(rows, { level: 1 });
    const { crc32 } = await import("node:zlib");
    const chunk = Buffer.alloc(body.length + 12);
    chunk.writeUInt32BE(body.length, 0); chunk.write("IDAT", 4); body.copy(chunk, 8); chunk.writeUInt32BE(crc32(chunk.subarray(4, body.length + 8)), body.length + 8);
    const noise = Buffer.concat([plain.subarray(0, at), chunk, plain.subarray(-12)]);
    images.file(OWNER, "r1", [image(noise)]);
    await images.settled();
    const [filed] = images.of(OWNER, "r1");
    const { type, bytes } = images.read(OWNER, filed!.id)!;
    expect(type).toBe("image/jpeg");
    expect(sniffImageType(bytes.subarray(0, 16))).toBe("image/jpeg");
    expect(imageSize(bytes)).toEqual({ width: 1600, height: 800 });
    expect(bytes.length).toBeLessThan(noise.length);
    expect(filed).toMatchObject({ width, height });
    expect(files()).toHaveLength(1);
    expect(statSync(join(dir(), files()[0]!)).mode & 0o777).toBe(0o600);
  });

  it("decodes nothing that is too much: a line the page cannot read, more than eight, a picture of too many pixels", async () => {
    const decoded = vi.spyOn(Buffer, "from");
    const sizes = () => decoded.mock.calls.flatMap(([value]) => typeof value === "string" ? [value.length] : []);
    // The transcript line holds a Read's picture twice: this one does not fit, though it would once.
    const big = image(Buffer.concat([solidPng(40, 20), Buffer.alloc(3.5 * 1024 * 1024)]));
    decoded.mockClear();
    images.file(OWNER, "long", [big], [[{ type: "tool_result", content: [big] }], { type: "image", file: { base64: big.source.data } }]);
    await images.settled();
    expect(sizes()).toEqual([]);
    images.file(OWNER, "fits", [big], [[{ type: "tool_result", content: [big] }]]);
    await images.settled();
    expect(images.of(OWNER, "fits")).toHaveLength(1);

    const small = image(solidPng(10, 10));
    decoded.mockClear();
    images.file(OWNER, "many", Array.from({ length: 100 }, () => small));
    await images.settled();
    expect(images.of(OWNER, "many")).toHaveLength(8);
    // Its first bytes, then the whole: neither for the ninth.
    expect(sizes().filter((size) => size === small.source.data.length)).toHaveLength(16);

    // Only the header says so: a few bytes that would take 400 MB drawn.
    const bomb = solidPng(10, 10);
    bomb.writeUInt32BE(10_000, 16); bomb.writeUInt32BE(10_000, 20);
    images.file(OWNER, "bomb", [image(bomb)]);
    await images.settled();
    expect(images.of(OWNER, "bomb")).toEqual([]);
    decoded.mockRestore();
  });

  it("the result's own work goes on at once; the picture is filed after it, then told of; a failure stays here", async () => {
    let free!: (bytes: number) => void;
    const told: string[] = [];
    const slow = store({ freeBytes: () => new Promise((done) => { free = done; }), onFiled: (_key, id) => { told.push(`${id}: ${images.of(OWNER, id).length} to see`); } });
    slow.file(OWNER, "r1", [image(solidPng(10, 10)), image(solidPng(20, 10))]);
    expect(existsSync(dir())).toBe(false);
    await vi.waitFor(() => { expect(free).toBeDefined(); });
    expect(files()).toEqual([]);
    expect(told).toEqual([]);
    free(1e12);
    await slow.settled();
    expect(told).toEqual(["r1: 2 to see"]);

    const broken = store({ freeBytes: () => Promise.reject(new Error("EIO")), onFiled: () => { told.push("broken"); } });
    broken.file(OWNER, "r2", [image(solidPng(10, 10))]);
    await expect(broken.settled()).resolves.toBeUndefined();
    expect(told).toEqual(["r1: 2 to see"]);
    // And the next one is kept all the same.
    store().file(OWNER, "r3", [image(solidPng(10, 10))]);
    await vi.waitFor(() => { expect(images.of(OWNER, "r3")).toHaveLength(1); });
  });

  it("holds at most 64 MB waiting for a slow disk: what comes past it is not kept, with a word in the log, and room comes back", async () => {
    const warned = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    let free!: (bytes: number) => void;
    const disk = new Promise<number>((done) => { free = done; });
    const slow = store({ freeBytes: () => disk });
    const big = [image(Buffer.concat([solidPng(10, 10), Buffer.alloc(5 * 1024 * 1024)]))];
    const fit = Math.floor(64 * 1024 * 1024 / big[0]!.source.data.length);
    for (let n = 0; n < fit + 3; n++) slow.file(OWNER, `r${n}`, big);
    expect(warned).toHaveBeenCalledTimes(3);
    free(1e12);
    await slow.settled();
    const kept = () => files().length;
    expect(kept()).toBe(fit);
    expect(images.of(OWNER, `r${fit}`)).toEqual([]);
    slow.file(OWNER, "later", big);
    await slow.settled();
    expect(kept()).toBe(fit + 1);
    warned.mockRestore();
  });

  it("leaves no file behind when the index cannot be written, and keeps nothing on a nearly full disk", async () => {
    mkdirSync(join(dir(), "index.jsonl"), { recursive: true });
    images.file(OWNER, "r1", [image(solidPng(10, 10)), image(solidPng(20, 10))]);
    await images.settled();
    expect(files()).toEqual([]);
    rmSync(join(dir(), "index.jsonl"), { recursive: true });

    const full = store({ freeBytes: async () => 4 * 1024 ** 3 });
    full.file(OWNER, "r1", [image(solidPng(10, 10))]);
    await full.settled();
    expect(readdirSync(dir())).toEqual([]);
  });

  it("prunes from the start and by the hour, with nothing new kept: a file no entry names goes, one being written stays", async () => {
    mkdirSync(dir(), { recursive: true });
    const orphan = (letter: string, hoursAgo: number) => {
      const path = join(dir(), `${letter.repeat(32)}.png`);
      writeFileSync(path, "half");
      utimesSync(path, Date.now() / 1000 - hoursAgo * 3600, Date.now() / 1000 - hoursAgo * 3600);
    };
    orphan("a", 2); orphan("b", 0);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    images.start();
    await images.settled();
    expect(files()).toEqual([`${"b".repeat(32)}.png`]);
    orphan("b", 2);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await images.settled();
    expect(files()).toEqual([]);
    images.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets go of what is past its age, and of the oldest past the cap", async () => {
    const pruned = async (options: ToolImagesOptions) => { const one = store(options); one.start(); one.stop(); await one.settled(); };
    vi.useFakeTimers({ toFake: ["Date"] });
    images.file(OWNER, "old", [image(solidPng(10, 10))]);
    await images.settled();
    vi.setSystemTime(Date.now() + 120_000);
    for (const id of ["new", "newer"]) images.file(OWNER, id, [image(solidPng(10, 10))]);
    await images.settled();
    await pruned({ maxAgeMs: 60_000 });
    expect(["old", "new", "newer"].map((id) => images.of(OWNER, id).length)).toEqual([0, 1, 1]);
    expect(files()).toHaveLength(2);
    await pruned({ maxBytes: solidPng(10, 10).length });
    expect(["new", "newer"].map((id) => images.of(OWNER, id).length)).toEqual([0, 1]);
    expect(files()).toHaveLength(1);
    expect(statSync(join(dir(), "index.jsonl")).mode & 0o777).toBe(0o600);
  });
});
