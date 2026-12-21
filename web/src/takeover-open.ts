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
