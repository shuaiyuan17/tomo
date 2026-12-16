import { useSyncExternalStore } from "react";

/**
 * Shared 1-second clock across every running timer (tasks, tool calls,
 * activity cards): one `setInterval` instead of one per row, paused while
 * the tab is hidden and synced immediately when it comes back.
 */
let nowValue = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function tick() {
  if (typeof document !== "undefined" && document.hidden) return;
  nowValue = Date.now();
  for (const listener of listeners) listener();
}

function onVisibility() {
  if (typeof document !== "undefined" && !document.hidden) tick();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    nowValue = Date.now();
    timer = setInterval(tick, 1_000);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

const noopSubscribe = () => () => {};
/**
 * With nobody subscribed the value is as old as the last tick: refreshed on
 * read, at most once a second. Never a bare Date.now(): React compares the
 * snapshot again after rendering, and one that differs every millisecond
 * re-renders until it gives up ("Maximum update depth exceeded").
 */
const getNow = () => {
  if (!timer && Math.abs(Date.now() - nowValue) >= 1_000) nowValue = Date.now();
  return nowValue;
};

/** A clock that ticks once a second while `active` (shared across callers). */
export function useNow(active: boolean): number {
  return useSyncExternalStore(active ? subscribe : noopSubscribe, getNow, getNow);
}

/** Keep second precision for a fresh item, then update only at minute
 * boundaries relative to its timestamp. Shares the running timers' clock. */
export function useItemTime(at: number): number {
  const snapshot = () => {
    const now = getNow();
    const age = now - at;
    return Math.abs(age) < 60_000 ? now : at + Math.trunc(age / 60_000) * 60_000;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Whole minutes since `at` (0 for one ahead of this clock): renders again only when that number changes. Shares the running timers' clock. */
export function useMinutesSince(at: number): number {
  const snapshot = () => Math.max(0, Math.floor((getNow() - at) / 60_000));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
