import { pictureRefusal } from "../../../src/home/image-size.js";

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
      // All of it, as on the server: a JPEG says its size after its metadata, however much of that there is.
      const text = atob(url.slice(data[0].length));
      if (pictureRefusal(Uint8Array.from(text, (char) => char.charCodeAt(0)))) throw new Error("picture refused");
    }
    return { src: url, release: () => {} };
  }
  const { type, bytes } = await read(url);
  if (type !== SVG && pictureRefusal(bytes)) throw new Error("picture refused");
  const src = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  return { src, release: () => URL.revokeObjectURL(src) };
}

/** A picture is drawn no larger than this. */
const PICTURE_MAX_PX = 1024;

/**
 * The picture at `url` as a canvas of at most PICTURE_MAX_PX a side: checked
 * by its header, then decoded by an <img> (so nothing in it runs), drawn
 * small, and the full-size image let go of. Rejects for one that is missing,
 * refused or not an image.
 */
export async function loadPicture(url: string): Promise<HTMLCanvasElement> {
  const source = await checkedPicture(url);
  try {
    const image = new Image();
    image.decoding = "async";
    await new Promise<void>((loaded, failed) => { image.onload = () => loaded(); image.onerror = () => failed(new Error("not an image")); image.src = source.src; });
    const natural = Math.max(image.naturalWidth, image.naturalHeight);
    const scale = natural ? Math.min(1, PICTURE_MAX_PX / natural) : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((image.naturalWidth || 512) * scale));
    canvas.height = Math.max(1, Math.round((image.naturalHeight || 512) * scale));
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { source.release(); }
}

/**
 * Where a scene's pictures come from when the server said which can be used
 * (`pictures`: each with its version): one that is listed is had from
 * `source`; one the scene names that is not listed (missing, refused) is
 * never asked for, and its panel stays empty. Undefined when nothing was
 * said (the embedded page): every picture is then asked for by its address.
 */
export function listedPictures(pictures: Readonly<Record<string, string>> | undefined, source: (name: string, version: string) => Promise<HTMLCanvasElement>): ((name: string) => Promise<HTMLCanvasElement>) | undefined {
  if (!pictures) return undefined;
  return (name) => Object.hasOwn(pictures, name) ? source(name, pictures[name]!) : Promise.reject(new Error("not a picture of this scene"));
}
