import { z } from "zod";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { redactSecrets } from "../redact.js";
import { zodIssueDetail } from "../zod-issues.js";
import { parseBoolLike } from "../bool-like.js";

// Every config value is checked by a zod schema. Invalid values fall back to
// their defaults, so CLI repair commands (`tomo init`, `tomo config`) keep
// working on a broken file, but each fallback is recorded in `configIssues`
// and `assertConfigValid()` (called at daemon startup, next to
// assertAuthConfigured) refuses to start with the full list.

/** The one list every config section records its problems in, in the order `buildConfig` meets them. */
export const issues: string[] = [];

interface Validator<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: z.ZodError };
}

/**
 * Render a config value for a `configIssues` entry.
 *
 * `configIssues` is printed by `tomo status`, the `tomo config` banner, and
 * `assertConfigValid()`'s throw (which lands in `~/.tomo/logs/launchd.err.log`
 * under launchd), so anything it stringifies is effectively published. The
 * validators run against whole objects (`parseChannels` checks a channel entry
 * in one go), so a mistyped `allowlist` would print its sibling `token`.
 *
 * Secret-named fields are therefore reduced to `***` plus their last four
 * characters. The message stays actionable: `label` and the zod path name the
 * failing field, and the operator can tell which token is on disk. `label` also
 * covers a value that is itself the secret (`groupSecret: 42`).
 */
export function describeValue(value: unknown, label?: string): string {
  const safe = redactSecrets(value, label === undefined ? undefined : fieldNameOf(label));
  try {
    return JSON.stringify(safe) ?? String(safe);
  } catch {
    return String(safe);
  }
}

/** Last path segment of an issue label: `auth.apiKey (ANTHROPIC_…)` → `apiKey`. */
function fieldNameOf(label: string): string {
  const [path = ""] = label.split(" ", 1);
  return path.slice(path.lastIndexOf(".") + 1).replace(/\[\d+\]$/, "");
}

/** Validate one value. Absent (undefined/null) → default, no issue. Invalid →
 *  default, with a descriptive entry in `configIssues`. */
export function validated<T>(label: string, schema: Validator<T>, raw: unknown, fallback: T): T {
  if (raw === undefined || raw === null) return fallback;
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const detail = zodIssueDetail(result.error);
  const fallbackNote = typeof fallback === "object" && fallback !== null
    ? "using defaults"
    // No label: the fallback is a default, not the operator's secret, and a
    // secret-named label would print `using "***"` for a plain `null` default.
    : `using ${describeValue(fallback)}`;
  issues.push(`${label}: ${detail} (got ${describeValue(raw, label)}; ${fallbackNote})`);
  return fallback;
}

/**
 * Environment overrides that were set but blank, and so were ignored.
 *
 * Not a startup blocker: falling back to the config file is right. It is
 * recorded because nothing (`tomo status`, `tomo config`) prints the effective
 * model or token, so `CLAUDE_MODEL=$TYPO` would look like a working override.
 * The daemon logs it once at startup.
 */
const ignoredEnvOverrides: string[] = [...defaultRuntimePaths.ignoredEnvOverrides];
export const ignoredEnvOverrideNames: readonly string[] = ignoredEnvOverrides;

/**
 * One line naming the blank overrides that were ignored, or undefined when
 * there were none. `tomo start` prints it whichever way startup goes: as a log
 * line on success, and after the error when a config assertion fails ("set
 * TELEGRAM_BOT_TOKEN" baffles someone whose shell has `TELEGRAM_BOT_TOKEN=`).
 */
export function ignoredEnvOverridesNotice(): string | undefined {
  if (ignoredEnvOverrides.length === 0) return undefined;
  return `Ignoring blank environment overrides (${ignoredEnvOverrides.join(", ")}); using the config file or default value`;
}

/**
 * Env var for a setting; empty string counts as unset.
 *
 * `FOO=` is how a shell, a launchd plist or a `.env` line blanks a variable,
 * and what `FOO=$UNSET` expands to. `process.env.FOO ?? file.foo` would let
 * that empty string win over the config file, so every env override the
 * config reads goes through here.
 *
 * `src/runtime-paths.ts` cannot import this (this module imports it) and keeps
 * its own copy of the rule.
 */
export function envVar(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (value.trim() === "") {
    if (!ignoredEnvOverrides.includes(name)) ignoredEnvOverrides.push(name);
    return undefined;
  }
  return value;
}

// Coercing schemas: config.json values arrive typed, env overrides as strings;
// z.coerce gives Number()-compatible semantics.
export const positiveInt = z.coerce.number().positive("expected a positive number").transform(Math.floor);
export const nonNegativeInt = z.coerce.number().min(0, "expected a non-negative number").transform(Math.floor);
export const positiveNumber = z.coerce.number().positive("expected a positive number");
export const boolLike = z.unknown().transform((value, ctx) => {
  const parsed = parseBoolLike(value);
  if (parsed !== undefined) return parsed;
  ctx.addIssue({ code: "custom", message: "expected a boolean (true/false, or yes/no/on/off/1/0)" });
  return z.NEVER;
});
/** Chat ids may be written as JSON numbers (Telegram); normalize to strings. */
export const chatId = z.union([z.string(), z.number()]).transform(String);

/** An object block read field by field: anything but an object is one issue, and its fields fall back to their defaults. */
export function block(label: string, raw: unknown): Record<string, unknown> {
  return validated(label, z.looseObject({}), raw, {}) as Record<string, unknown>;
}
