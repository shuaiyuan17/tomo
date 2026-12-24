import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { pruneTools } from "../src/lcm/prune-tools.js";
import { SessionStore } from "../src/sessions/store.js";
import { sleep } from "../src/sleep.js";
import { WebData } from "../src/web/data.js";
import { imageSize, sniffImageType } from "../src/web/image-type.js";
import { webSessionId } from "../src/web/owner.js";
import type { SessionTools } from "../src/web/protocol.js";
import { ToolImages, toolImagesDir } from "../src/web/tool-images.js";
import { solidPng } from "./helpers/png.js";

const OWNER = "dm:owner", GROUP = "telegram:-100";
let home: string;
let images: ToolImages;
let data: WebData;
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
const tools = (key: string) => data.tools(webSessionId(key), { from: 0 });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tomo-tool-images-"));
  lines.clear();
  for (const name of ["sessions", "sdk", "workspace"]) mkdirSync(join(home, name));
  const store = new SessionStore(join(home, "sessions"), 20, join(home, "sdk"), { dbPath: join(home, "tomo.db") });
  store.setSdkSessionId(OWNER, sdk(OWNER));
  store.setSdkSessionId(GROUP, sdk(GROUP));
  images = new ToolImages(dir());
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

  it("is served to its own conversation only: not to a group, nor by an id from elsewhere", () => {
    images.file(OWNER, "r1", [image(solidPng(40, 20))]);
    const { id } = images.of(OWNER, "r1")[0]!;
    const refused = expect.objectContaining({ status: 404 });
    expect(() => data.toolImage(webSessionId(GROUP), id)).toThrow(refused);
    expect(() => data.toolImage(webSessionId("task:s1"), id)).toThrow(refused);
    expect(() => data.toolImage(webSessionId(OWNER), "0".repeat(32))).toThrow(refused);
    expect(() => data.toolImage(webSessionId(OWNER), "../index")).toThrow(refused);
    expect(images.of(GROUP, "r1")).toEqual([]);
  });

  it("waits a moment for a result written just before its picture is filed", async () => {
    const bytes = solidPng(40, 20);
    read(OWNER, "r1", "/tmp/a.png", bytes, false, Date.now());
    const filed = sleep(50).then(() => images.file(OWNER, "r1", [image(bytes)]));
    const [page] = await Promise.all([tools(OWNER), filed]);
    expect(result(page, "r1").pictures).toHaveLength(1);
  });
});

describe("keeping tools' pictures", () => {
  it("keeps every picture of a result, in order, private to this user; not what only claims to be one", () => {
    images.file(OWNER, "r1", [{ type: "text", text: "Two shots" }, image(solidPng(10, 20)), image(Buffer.from("<svg/>")), image(solidPng(30, 20))]);
    expect(images.of(OWNER, "r1").map(({ width }) => width)).toEqual([10, 30]);
    expect(statSync(dir()).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(dir())) expect(statSync(join(dir(), name)).mode & 0o777).toBe(0o600);
    for (const content of [undefined, "text", [null], [{ type: "image" }], [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }]]) images.file(OWNER, "r2", content);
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
    const [filed] = images.of(OWNER, "r1");
    expect(images.read(OWNER, filed!.id)?.bytes.length).toBe(noise.length);
    await images.settled();
    const { type, bytes } = images.read(OWNER, filed!.id)!;
    expect(type).toBe("image/jpeg");
    expect(sniffImageType(bytes.subarray(0, 16))).toBe("image/jpeg");
    expect(imageSize(bytes)).toEqual({ width: 1600, height: 800 });
    expect(bytes.length).toBeLessThan(noise.length);
    expect(images.of(OWNER, "r1")).toEqual([filed]);
    expect(files()).toHaveLength(1);
    expect(statSync(join(dir(), files()[0]!)).mode & 0o777).toBe(0o600);
  });

  it("lets go of what is past its age, and of the oldest past the cap, as new ones come", () => {
    const limits = (over: object) => new ToolImages(dir(), { maxAgeMs: 60_000, maxBytes: 1e9, pruneEveryMs: 0, ...over });
    vi.useFakeTimers({ toFake: ["Date"] });
    limits({}).file(OWNER, "old", [image(solidPng(10, 10))]);
    vi.setSystemTime(Date.now() + 120_000);
    limits({}).file(OWNER, "new", [image(solidPng(10, 10))]);
    expect(images.of(OWNER, "old")).toEqual([]);
    expect(images.of(OWNER, "new")).toHaveLength(1);
    expect(files()).toHaveLength(1);
    limits({ maxBytes: solidPng(10, 10).length }).file(OWNER, "newer", [image(solidPng(10, 10))]);
    expect(images.of(OWNER, "new")).toEqual([]);
    expect(files()).toHaveLength(1);
  });
});
