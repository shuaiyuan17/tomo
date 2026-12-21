/** Which takeover the viewer shows, between the card (in the composer) and the viewer (beside the app, in its own chunk). */
import { useSyncExternalStore } from "react";
import type { WebTakeoverTicket } from "../../src/web/takeover-protocol.js";

export interface OpenTakeover { id: string; ticket: WebTakeoverTicket }
let current: OpenTakeover | null = null;
const listeners = new Set<() => void>();

export function openTakeover(value: OpenTakeover | null): void {
  current = value;
  for (const fn of listeners) fn();
}

export function useOpenTakeover(): OpenTakeover | null {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => current, () => null);
}

/** Why the last takeover could not start, shown after its card has gone (`changed`: the page is no longer the one asked about). */
let notice: "changed" | null = null;
const noticeListeners = new Set<() => void>();

export function noteTakeover(value: "changed" | null): void {
  notice = value;
  for (const fn of noticeListeners) fn();
}

export function useTakeoverNotice(): "changed" | null {
  return useSyncExternalStore((fn) => { noticeListeners.add(fn); return () => { noticeListeners.delete(fn); }; }, () => notice, () => null);
}
