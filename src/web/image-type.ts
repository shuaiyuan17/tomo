/** The image type a file's leading bytes declare (PNG, JPEG, GIF, WebP, HEIC), if any. SVG is never one. */
export function sniffImageType(head: Buffer): string | undefined {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (head.length >= 12 && head.subarray(4, 8).toString("latin1") === "ftyp" && /^(heic|heix|hevc|mif1|msf1)$/.test(head.subarray(8, 12).toString("latin1"))) return "image/heic";
  return undefined;
}

/** Enough of a picture's file for imageSize: a photo's EXIF block, preview and colour profile come before its size. */
export const IMAGE_HEAD_BYTES = 256 * 1024;

/** A PNG's, JPEG's, GIF's or WebP's width and height as shown (a JPEG's EXIF turn applied), from its leading bytes; undefined when they do not say. */
export function imageSize(head: Buffer): { width: number; height: number } | undefined {
  try {
    const size = readSize(head);
    return size && size.width > 0 && size.height > 0 ? size : undefined;
  } catch { return undefined; } // Cut short: a read past the end throws.
}

function readSize(head: Buffer): { width: number; height: number } | undefined {
  switch (sniffImageType(head.subarray(0, 16))) {
    case "image/png": return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    case "image/gif": return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
    case "image/webp": switch (head.toString("latin1", 12, 16)) {
      case "VP8X": return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
      case "VP8L": { const bits = head.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
      case "VP8 ": return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
      default: return undefined;
    }
    case "image/jpeg": return jpegSize(head);
    default: return undefined;
  }
}

function jpegSize(head: Buffer): { width: number; height: number } | undefined {
  let turned = false;
  for (let at = 2; ;) {
    if (head.readUInt8(at) !== 0xff) return undefined;
    const marker = head.readUInt8(at + 1);
    if (marker === 0xff) { at++; continue; }
    const length = head.readUInt16BE(at + 2);
    // SOF0 to SOF15, less the three in that range that are not frames (DHT, JPG, DAC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = head.readUInt16BE(at + 5), width = head.readUInt16BE(at + 7);
      return turned ? { width: height, height: width } : { width, height };
    }
    if (marker === 0xe1 && head.toString("latin1", at + 4, at + 10) === "Exif\0\0") turned = exifTurned(head.subarray(at + 10, at + 2 + length));
    at += 2 + length;
  }
}

/** Whether the EXIF orientation (tag 0x0112) lays the picture on its side. */
function exifTurned(tiff: Buffer): boolean {
  try {
    const little = tiff.toString("latin1", 0, 2) === "II";
    const u16 = (at: number) => little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
    const first = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
    for (let i = 0, count = u16(first); i < count; i++) {
      const entry = first + 2 + i * 12;
      if (u16(entry) === 0x0112) return u16(entry + 8) >= 5;
    }
  } catch { /* Damaged: shown as it lies. */ }
  return false;
}
