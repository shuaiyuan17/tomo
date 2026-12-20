import { log } from "./logger.js";

/**
 * IANA time zones for person records, through `Intl`: always a region
 * identifier, never a stored offset, so DST is the data's job. On the message
 * path, so a bad value returns `undefined` (warned once per value), never
 * throws.
 */

/** Distinct values already warned about, so a bad record logs once, not per message. */
const warned = new Set<string>();
/** Past the cap values go unrecorded rather than the set cleared, which would warn about all of them again. */
const MAX_WARNED = 200;
/** Emitted once, the first time a value has to go unrecorded. */
let suppressionAnnounced = false;

/** Fallback for a runtime without `Intl.supportedValuesOf`. */
const TZ_REGIONS = new Set([
  "Africa", "America", "Antarctica", "Arctic", "Asia",
  "Atlantic", "Australia", "Europe", "Indian", "Pacific",
]);

/** Canonical zone names the runtime knows, or null where unavailable. */
const SUPPORTED_ZONES: ReadonlySet<string> | null = (() => {
  try {
    const values = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
    return values && values.length > 0 ? new Set(values) : null;
  } catch {
    return null;
  }
})();

/**
 * A region (`Continent/City`), not a pseudo-zone that behaves like an offset:
 * `+09:00`, anything without `/` (`UTC`, `EST`: ICU maps `EST` to
 * America/Panama, which has no DST, an hour wrong every summer while looking
 * healthy), and `Etc/`. Checked on the raw value too, since canonicalization
 * varies by ICU version. Region aliases (`US/Pacific`) are accepted.
 */
function isRegionZone(raw: string, canonical: string): boolean {
  if (/^[+-]/.test(raw)) return false;
  for (const name of [raw, canonical]) {
    const slash = name.indexOf("/");
    if (slash <= 0) return false;
    if (name.slice(0, slash).toLowerCase() === "etc") return false;
  }
  // The runtime's list decides; the region prefix is the fallback.
  if (SUPPORTED_ZONES?.has(canonical)) return true;
  return TZ_REGIONS.has(canonical.slice(0, canonical.indexOf("/")));
}

/** `US/Pacific` → `America/Los_Angeles`; undefined for a value not stored or rendered. Silent (see `validTimeZone`). */
export function canonicalTimeZone(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat("en-US", { timeZone: v }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
  return isRegionZone(v, canonical) ? canonical : undefined;
}

/** True when `value` is an identifier this codebase will store and render. */
export function isValidTimeZone(value: string | undefined): boolean {
  return canonicalTimeZone(value) !== undefined;
}

/** For read paths, where a broken record degrades quietly to no zone; logs once. */
export function validTimeZone(value: string | undefined, context: Record<string, unknown> = {}): string | undefined {
  const canonical = canonicalTimeZone(value);
  if (canonical) return canonical;
  const raw = value?.trim();
  if (!raw || warned.has(raw)) return undefined;
  if (warned.size >= MAX_WARNED) {
    if (!suppressionAnnounced) {
      suppressionAnnounced = true;
      log.warn(
        { distinctValues: warned.size },
        "Too many distinct unusable time zones; further invalid timezone warnings are suppressed",
      );
    }
    return undefined;
  }
  warned.add(raw);
  log.warn({ ...context, timezone: raw }, "Ignoring an unusable time zone (expected an IANA identifier)");
  return undefined;
}

/** `MM/DD HH:mm ZZZ`; the host's zone when undefined. Matches the inbound stamp's host segment exactly, so the two compare. */
export function formatZonedClock(now: Date, timeZone?: string): string {
  const zoneOpt = timeZone ? { timeZone } : {};
  const date = now.toLocaleDateString("en-US", { ...zoneOpt, month: "2-digit", day: "2-digit" });
  const time = now.toLocaleTimeString("en-US", { ...zoneOpt, hour: "2-digit", minute: "2-digit", hour12: false });
  const zone = now.toLocaleTimeString("en-US", { ...zoneOpt, timeZoneName: "short" }).split(" ").pop();
  return `${date} ${time} ${zone}`;
}
