/**
 * One `Range: bytes=…` header against a body of `total` bytes, for the
 * routes a `<video>` or `<audio>` reads (Safari asks for media in ranges and
 * plays nothing, nor seeks, without them). Only a single range is honoured;
 * a header that is not one (several ranges, another unit, garbage) is read
 * as no header at all, and the whole body is served, as RFC 9110 allows.
 *
 * - `full`: no usable header: 200 with every byte.
 * - `partial`: 206 with bytes `start`..`end`, both inclusive.
 * - `unsatisfiable`: 416 with `Content-Range: bytes *\/total`.
 */
export type ByteRange = { kind: "full" } | { kind: "partial"; start: number; end: number } | { kind: "unsatisfiable" };

export function byteRange(header: string | string[] | undefined, total: number): ByteRange {
  const range = typeof header === "string" ? /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim()) : null;
  if (!range || (!range[1] && !range[2])) return { kind: "full" };
  // `bytes=-N`: the last N bytes.
  const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
  if (start >= total || start > end) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end };
}

/** The status and the headers that go with `range` (to be spread over the route's own). */
export function rangeHeaders(range: ByteRange, total: number): { status: 200 | 206 | 416; headers: Record<string, string | number> } {
  if (range.kind === "unsatisfiable") return { status: 416, headers: { "accept-ranges": "bytes", "content-range": `bytes */${total}`, "content-length": 0 } };
  if (range.kind === "partial") {
    return { status: 206, headers: { "accept-ranges": "bytes", "content-range": `bytes ${range.start}-${range.end}/${total}`, "content-length": range.end - range.start + 1 } };
  }
  return { status: 200, headers: { "accept-ranges": "bytes", "content-length": total } };
}
