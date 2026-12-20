/**
 * A boolean as a config file may spell it: `true`/`false`, or one of the
 * strings yes/no, on/off, true/false, 1/0 (any case, spaces around ignored).
 * Undefined for anything else, a number included. The one reading of such a
 * value: the config schema (`boolLike`, config/validate.ts) and whoever reads
 * config.json without loading the config (`tomo doctor`) both ask here.
 */
export function parseBoolLike(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  return undefined;
}
