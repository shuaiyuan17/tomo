import { describe, expect, it, vi } from "vitest";
import { ImagePreviews } from "../src/web/image-preview.js";

const jpeg = (bytes: number) => {
  const data = Buffer.alloc(bytes);
  data.set([0xff, 0xd8, 0xff, 0xda]);
  return data;
};
const file = { type: "image/jpeg", bytes: jpeg(72 * 1024) };
const small = jpeg(32);

describe("opt-in chat previews", () => {
  it("only uses smaller, same-format results and never decodes arbitrary inputs or rotated photos", async () => {
    const resize = vi.fn(async () => small);
    const previews = new ImagePreviews(resize);
    for (const size of [null, "2000", "0"]) expect(await previews.bytes(file, size)).toBe(file.bytes);
    const rotated = jpeg(80 * 1024);
    rotated.set(Buffer.from("ffd8ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex"));
    for (const image of [{ ...file, type: "application/octet-stream" }, { ...file, bytes: Buffer.alloc(80 * 1024) },
      { ...file, bytes: rotated }, { ...file, bytes: small }]) expect(await previews.bytes(image, "560")).toBe(image.bytes);
    expect(resize).not.toHaveBeenCalled();
    expect(await previews.bytes(file, "560")).toBe(small);
    expect(resize).toHaveBeenCalledWith(file.bytes, "mjpeg", 560);
    resize.mockRejectedValueOnce(new Error("decoder unavailable")).mockResolvedValueOnce(Buffer.from("not an image")).mockResolvedValueOnce(jpeg(80 * 1024));
    for (let i = 0; i < 3; i++) expect(await previews.bytes(file, "840")).toBe(file.bytes);
  });

  it("preserves PNG alpha, and leaves animated PNG and GIF alone", async () => {
    const bytes = Buffer.alloc(80 * 1024);
    bytes.set(Buffer.from("89504e470d0a1a0a", "hex"));
    const result = bytes.subarray(0, 64);
    const resize = vi.fn(async () => result);
    const previews = new ImagePreviews(resize);
    expect(await previews.bytes({ type: "image/png", bytes }, "840")).toBe(result);
    expect(resize).toHaveBeenCalledWith(bytes, "png", 840);
    bytes.write("acTL", 42);
    expect(await previews.bytes({ type: "image/png", bytes }, "840")).toBe(bytes);
    bytes.write("GIF89a", 0);
    expect(await previews.bytes({ type: "image/gif", bytes }, "560")).toBe(bytes);
    expect(resize).toHaveBeenCalledTimes(1);
  });

  it("admits two decodes and four waiters; releases the queue on failure too", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0, peak = 0, count = 0;
    const previews = new ImagePreviews(async () => {
      peak = Math.max(peak, ++active);
      const first = ++count === 1;
      await gate; active--;
      if (first) throw new Error("could not convert");
      return small;
    });
    const pending = Array.from({ length: 6 }, () => previews.bytes(file, "560"));
    expect(active).toBe(2);
    expect(await previews.bytes(file, "560")).toBe(file.bytes);
    release();
    const [failed, ...rest] = await Promise.all(pending);
    expect(failed).toBe(file.bytes);
    expect(rest.every((bytes) => bytes === small)).toBe(true);
    expect(peak).toBe(2);
    expect(await previews.bytes(file, "560")).toBe(small);
  });
});
