import { useLayoutEffect, useRef } from "react";
import { useIsPresent } from "motion/react";
import { cn } from "@/lib/utils";

/**
 * The video files the page plays itself, in the browser's own `<video>`, from
 * a route that serves them in ranges (the Shelf's `/api/v1/shelf/video`).
 * The same extensions the server serves as video (src/shelf/files.ts
 * shelfVideoType); whether the browser can decode one is only known by trying.
 */
export const isVideoName = (name: string) => /\.(?:mp4|m4v|mov|webm)$/i.test(name);

/**
 * A video in the browser's own player: its controls, inline on a phone, only
 * its first bytes read until it is played. `onFailed` when it cannot be shown:
 * the browser gave up on it (an `error`: a codec it cannot decode, a file
 * that is not a video), or it has no picture to show (a video track it cannot
 * decode while the sound plays on, as Firefox does with HEVC), so the caller
 * offers the download in place of a black box. On its way out (an exit
 * animation around it) it stops at once: closed, it is not heard any more.
 */
export function VideoPlayer({ src, title, onFailed, className, ...rest }:
  { src: string; title: string; onFailed: () => void; className?: string; "data-testid"?: string; "data-preview-video"?: string }) {
  const present = useIsPresent();
  const video = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => { if (!present) video.current?.pause(); }, [present]);
  return <video ref={video} src={src} title={title} aria-label={title} controls playsInline preload="metadata"
    onError={onFailed} onLoadedMetadata={(e) => { if (!e.currentTarget.videoWidth && !e.currentTarget.videoHeight) onFailed(); }}
    className={cn("block bg-black object-contain", className)} {...rest} />;
}
