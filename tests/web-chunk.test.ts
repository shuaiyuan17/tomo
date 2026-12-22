import { expect, it, vi } from "vitest";
import { chunk, ChunkLoadError, type ServerBuild } from "../web/src/chunk.js";

/** Loading a lazy chunk through a bad moment (web/src/chunk.ts). The reload after it: tests/e2e/stale-chunks.e2e.ts. */
const deps = (...builds: ServerBuild[]) => ({ build: vi.fn(async () => builds.length > 1 ? builds.shift()! : builds[0]), sleep: vi.fn(async () => {}) });
const failing = (times: number) => { let left = times; return vi.fn(async () => { if (left-- > 0) throw new TypeError("import failed"); return "module"; }); };

it("waits out a restart, however long, without using up its tries", async () => {
  const load = failing(12);
  await expect(chunk(load, deps(...Array<ServerBuild>(11).fill("down"), "same"))()).resolves.toBe("module");
  expect(load).toHaveBeenCalledTimes(13);
});

it("gives up after three more tries while the server answers with the same build", async () => {
  const load = failing(Infinity);
  await expect(chunk(load, deps("same"))()).rejects.toBeInstanceOf(ChunkLoadError);
  expect(load).toHaveBeenCalledTimes(4);
});

it("tries once more when the server runs another build (the old chunk may be kept), then gives up", async () => {
  const gone = failing(Infinity);
  await expect(chunk(gone, deps("other"))()).rejects.toBeInstanceOf(ChunkLoadError);
  expect(gone).toHaveBeenCalledTimes(2);
  await expect(chunk(failing(1), deps("other"))()).resolves.toBe("module");
});

it("shares a load under way, and starts afresh after a failure", async () => {
  const load = failing(4);
  const get = chunk(load, deps("same"));
  const both = [get(), get()];
  expect(both[0]).toBe(both[1]);
  await expect(both[0]).rejects.toBeInstanceOf(ChunkLoadError);
  await expect(get()).resolves.toBe("module");
});

it("once(): a single try, with no question to the server; a failure leaves the next load as if it had never been", async () => {
  const load = failing(1), asked = deps("down");
  const get = chunk(load, asked);
  await expect(get.once()).rejects.toBeInstanceOf(TypeError);
  expect(load).toHaveBeenCalledTimes(1);
  expect(asked.build).not.toHaveBeenCalled();
  expect(get.loaded()).toBeUndefined();
  await expect(get()).resolves.toBe("module");
  expect(get.loaded()).toBe("module");
});
