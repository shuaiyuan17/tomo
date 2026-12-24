/**
 * The pictures this tab has just sent, by request: how large they show and,
 * for a moment, the local copy. The bubble goes from that copy (pending) to
 * the one the server filed (recorded), which has to be fetched: with these it
 * keeps its size and its picture meanwhile, rather than shrinking to a
 * placeholder and growing back, the whole conversation with it.
 */
export interface SentPicture { width: number; height: number; /** The local copy, while its object URL is good. */ preview?: string }

/** A message's thumbnail is at most this tall and wide (message-body.tsx). */
const THUMB_PX = 280;
const byRequest = new Map<string, Array<SentPicture | undefined>>();
const MAX_KEPT = 64;

/** How large a picture of this natural size shows as a thumbnail of at most `max` by `maxHeight`. */
export function thumbSize(naturalWidth: number, naturalHeight: number, max = THUMB_PX, maxHeight = max): { width: number; height: number } | undefined {
  if (!(naturalWidth > 0 && naturalHeight > 0)) return undefined;
  const scale = Math.min(1, max / naturalWidth, maxHeight / naturalHeight);
  return { width: Math.round(naturalWidth * scale), height: Math.round(naturalHeight * scale) };
}

export function keepSentPictures(requestId: string, pictures: ReadonlyArray<{ preview: string; natural?: { width: number; height: number } }>): void {
  byRequest.set(requestId, pictures.map(({ preview, natural }) => {
    const size = natural && thumbSize(natural.width, natural.height);
    return size && { ...size, preview };
  }));
  if (byRequest.size > MAX_KEPT) byRequest.delete(byRequest.keys().next().value!);
}
export const sentPictures = (requestId: string | undefined) => requestId ? byRequest.get(requestId) : undefined;
/** The local copies are going: what shows them keeps them, what comes later reads the server's. */
export function dropSentPreviews(requestId: string): void {
  const kept = byRequest.get(requestId);
  if (kept) byRequest.set(requestId, kept.map((picture) => picture && { width: picture.width, height: picture.height }));
}
