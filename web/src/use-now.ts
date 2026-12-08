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
const getNow = () => nowValue;
const getStaticNow = () => Date.now();

/** A clock that ticks once a second while `active` (shared across callers). */
export function useNow(active: boolean): number {
  return useSyncExternalStore(active ? subscribe : noopSubscribe, active ? getNow : getStaticNow, getStaticNow);
}
