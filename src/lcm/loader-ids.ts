import { isRawJsonlLine } from "../jsonl.js";

/**
 * The ids `getSessionMessages` shows events under: the event's `uuid`, except
 * a mid-turn `queued_command` attachment, shown as a user message under its
 * `source_uuid` when the SDK would convert it (string or array prompt, not
 * meta, no forwarded lineage, a source_uuid no other event has or took
 * first). The SDK's positional gate is not mirrored; an id it leaves
 * unconverted is unique and harmless. Re-check on SDK upgrades:
 * tests/lcm-chain-contract.test.ts pins it.
 */
export function loaderVisibleIds(events: readonly unknown[]): (string | undefined)[] {
  const ownUuids = new Set<string>();
  for (const e of events) {
    const uuid = asEvent(e)?.uuid;
    if (typeof uuid === "string" && uuid) ownUuids.add(uuid);
  }
  const taken = new Set<string>();
  return events.map((entry) => {
    const e = asEvent(entry);
    if (!e) return undefined;
    const own = typeof e.uuid === "string" && e.uuid ? e.uuid : undefined;
    const source = convertedSourceUuid(e);
    if (source === undefined || source === own) return own;
    if (ownUuids.has(source) || taken.has(source)) return own;
    taken.add(source);
    return source;
  });
}

type FileEvent = { uuid?: unknown; type?: unknown; attachment?: unknown };

function asEvent(entry: unknown): FileEvent | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry) || isRawJsonlLine(entry)) return undefined;
  return entry as FileEvent;
}

/** The source_uuid if `zMe`/`K$` would convert this event (positional gate aside), else undefined. */
function convertedSourceUuid(e: FileEvent): string | undefined {
  if (e.type !== "attachment" || typeof e.attachment !== "object" || e.attachment === null) return undefined;
  const a = e.attachment as Record<string, unknown>;
  if (a.type !== "queued_command") return undefined;
  if (typeof a.prompt !== "string" && !Array.isArray(a.prompt)) return undefined;
  if (Boolean(a.isMeta) && !keptMetaOrigin(a.origin)) return undefined;
  if (hasForwardedIntent(a.forwardedIntent)) return undefined;
  return typeof a.source_uuid === "string" && a.source_uuid ? a.source_uuid : undefined;
}

/** `UT(Q$(origin))`: RLe with udsInboxEnabled. */
function keptMetaOrigin(origin: unknown): boolean {
  if (typeof origin !== "object" || origin === null) return false;
  const o = origin as { kind?: unknown };
  if (typeof o.kind !== "string") return false;
  return ["channel", "observer", "observer-activity", "slack-ping", "voice-call", "peer"].includes(o.kind);
}

/** `bLe(forwardedIntent) !== undefined`: an object with a non-empty string `lineage`. */
function hasForwardedIntent(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const lineage = (value as { lineage?: unknown }).lineage;
  return typeof lineage === "string" && lineage.length > 0;
}

/** An id shared by a removed and a kept event counts as removed: refusing beats missing one. */
export function removedLoaderIds(events: readonly unknown[], removed: (index: number) => boolean): Set<string> {
  const out = new Set<string>();
  loaderVisibleIds(events).forEach((id, i) => { if (id !== undefined && removed(i)) out.add(id); });
  return out;
}
