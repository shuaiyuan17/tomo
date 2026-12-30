import { pictureRefusal } from "../../../src/home/image-size.js";
import { PICTURE_LIMITS } from "../../../src/home/model-limits.js";

/**
 * A hung picture, looked at before the browser decodes it. A PNG, JPEG or
 * WebP says in its first bytes how many pixels it is; one that is over
 * PICTURE_LIMITS, or does not say, is never given to an <img>, so the browser
 * never sets aside the memory for it. (The server refuses such a file too,
 * and says why to Tomo: src/home/files.ts. This is the page not taking the
 * server's word for it, and the embedded page, which is handed its pictures
 * by an app.) An SVG has no pixels of its own and is passed on as it is.
 */

const SVG = "image/svg+xml";
export interface PictureSource {
  /** What an <img> may load: the address checked, or a blob: address of the very bytes that were. */
  src: string;
  /** Once the image has loaded or failed. */
  release(): void;
}

type Read = (url: string) => Promise<{ type: string; bytes: Uint8Array }>;
const fetched: Read = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error("no picture");
  return { type: (response.headers.get("content-type") ?? "").split(";")[0]!.trim(), bytes: new Uint8Array(await response.arrayBuffer()) };
};

/** Rejects for a picture that cannot be had or may not be decoded; the panel then stays blank, as for a missing one. */
export async function checkedPicture(url: string, read: Read = fetched): Promise<PictureSource> {
  const data = /^data:([^;,]+);base64,/.exec(url);
  if (data) {
    // The embedded page: no request can be made there, and none is needed to read the header out of the address itself.
    if (data[1] !== SVG) {
      const chars = Math.ceil(PICTURE_LIMITS.headBytes / 3) * 4;
      // A whole number of four-character groups: the start of base64 is base64.
      const text = atob(url.slice(data[0].length, data[0].length + chars));
      if (pictureRefusal(Uint8Array.from(text, (char) => char.charCodeAt(0)))) throw new Error("picture refused");
    }
    return { src: url, release: () => {} };
  }
  const { type, bytes } = await read(url);
  if (type !== SVG && pictureRefusal(bytes.subarray(0, PICTURE_LIMITS.headBytes))) throw new Error("picture refused");
  const src = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  return { src, release: () => URL.revokeObjectURL(src) };
}
