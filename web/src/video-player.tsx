import { useLayoutEffect, useRef, type RefObject } from "react";
import { useIsPresent } from "motion/react";
import { cn } from "@/lib/utils";

/**
 * The video files the page plays itself, in the browser's own `<video>`, from
 * a route that serves them in ranges (the Shelf's `/api/v1/shelf/video`, a
 * chat's `/api/v1/sessions/:id/video`).
 * The same extensions the server serves as video (src/shelf/files.ts
 * shelfVideoType); whether the browser can decode one is only known by trying.
 */
export const isVideoName = (name: string) => /\.(?:mp4|m4v|mov|webm)$/i.test(name);

interface Playing { time: number; muted: boolean; volume: number; rate: number; until: number }
/** The players that went while they played, by `playsOnAs`. */
const playing = new Map<string, Playing>();
/** How long after one went another is still the same video drawn anew, not the reader coming back to it. */
const DRAWN_ANEW_MS = 1_000;

/** Did the player of `id` go a moment ago, playing? */
export const wasPlaying = (id: string) => (playing.get(id)?.until ?? 0) > performance.now();

/** A reply's video is another element once its turn is recorded: what played goes on from there. */
function usePlaysOn(video: RefObject<HTMLVideoElement | null>, id: string | undefined): void {
  useLayoutEffect(() => {
    const player = video.current;
    if (!player || id === undefined) return;
    const from = wasPlaying(id) ? playing.get(id) : undefined;
    playing.delete(id);
    const go = () => {
      if (!from) return;
      player.muted = from.muted; player.volume = from.volume; player.playbackRate = from.rate; player.currentTime = from.time;
      // Refused where a page may not start sound by itself: it stands where it was, paused.
      player.play().catch(() => undefined);
    };
    player.addEventListener("loadedmetadata", go, { once: true });
    return () => {
      player.removeEventListener("loadedmetadata", go);
      if (!player.paused && !player.ended) playing.set(id, { time: player.currentTime, muted: player.muted, volume: player.volume, rate: player.playbackRate, until: performance.now() + DRAWN_ANEW_MS });
    };
  }, [video, id]);
}

/** Shown outside the page: full screen or picture in picture. Safari says so on the video itself (a phone's full screen has no other sign). */
function outsidePage(video: HTMLVideoElement): boolean {
  const mode = (video as HTMLVideoElement & { webkitPresentationMode?: string }).webkitPresentationMode;
  return (mode !== undefined && mode !== "inline") || document.pictureInPictureElement === video || !!document.fullscreenElement?.contains(video);
}
/** A video starts, or comes back into the page. */
const BACK_IN_PAGE = ["play", "leavepictureinpicture", "webkitpresentationmodechanged", "fullscreenchange"] as const;

/**
 * Videos in `area`, a part of the page kept mounted while `hidden`: one that
 * plays stops as the area is hidden and stays where it was, for the reader to
 * go on. One shown outside the page plays on until it is back in it.
 */
export function useQuietWhileHidden(area: RefObject<HTMLElement | null>, hidden: boolean): void {
  useLayoutEffect(() => {
    const el = area.current;
    if (!hidden || !el) return;
    const quiet = () => { for (const video of el.querySelectorAll("video")) if (!video.paused && !outsidePage(video)) video.pause(); };
    quiet();
    for (const type of BACK_IN_PAGE) el.addEventListener(type, quiet, true);
    return () => { for (const type of BACK_IN_PAGE) el.removeEventListener(type, quiet, true); };
  }, [area, hidden]);
}

/**
 * A video in the browser's own player: its controls, inline on a phone, only
 * its first bytes read until it is played. `onFailed` when it cannot be shown:
 * the browser gave up on it (an `error`: a codec it cannot decode, a file
 * that is not a video), or it has no picture to show (a video track it cannot
 * decode while the sound plays on, as Firefox does with HEVC), so the caller
 * offers the download in place of a black box. On its way out (an exit
 * animation around it) it stops at once: closed, it is not heard any more.
 * `playsOnAs`: names the video, for a player whose element may be replaced
 * while it plays (usePlaysOn).
 */
export function VideoPlayer({ src, title, onFailed, playsOnAs, className, ...rest }:
  { src: string; title: string; onFailed: () => void; playsOnAs?: string; className?: string; "data-testid"?: string; "data-preview-video"?: string }) {
  const present = useIsPresent();
  const video = useRef<HTMLVideoElement>(null);
  usePlaysOn(video, playsOnAs);
  useLayoutEffect(() => { if (!present) video.current?.pause(); }, [present]);
  return <video ref={video} src={src} title={title} aria-label={title} controls playsInline preload="metadata"
    onError={onFailed} onLoadedMetadata={(e) => { if (!e.currentTarget.videoWidth && !e.currentTarget.videoHeight) onFailed(); }}
    className={cn("block bg-black object-contain", className)} {...rest} />;
}
