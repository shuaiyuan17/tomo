import { z } from "zod";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { redactSecrets } from "../redact.js";
import { zodIssueDetail } from "../zod-issues.js";
import { parseBoolLike } from "../bool-like.js";

// Invalid values fall back to defaults so repair commands keep working; each
// is recorded in `configIssues`, and `assertConfigValid()` refuses daemon start.

/** The one list every config section records its problems in, in the order `buildConfig` meets them. */
export const issues: string[] = [];

interface Validator<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: z.ZodError };
}

/**
 * `configIssues` is printed and logged, and validators see whole objects (a
 * bad `allowlist` would print its sibling `token`), so secret-named fields,
 * or a `label` that is itself a secret, show as `***` plus the last four.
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

/** Not a blocker, but nothing prints the effective value, so `CLAUDE_MODEL=$TYPO` would look like a working override. */
const ignoredEnvOverrides: string[] = [...defaultRuntimePaths.ignoredEnvOverrides];
export const ignoredEnvOverrideNames: readonly string[] = ignoredEnvOverrides;

/** `tomo start` prints it either way ("set TELEGRAM_BOT_TOKEN" baffles a shell with `TELEGRAM_BOT_TOKEN=`). */
export function ignoredEnvOverridesNotice(): string | undefined {
  if (ignoredEnvOverrides.length === 0) return undefined;
  return `Ignoring blank environment overrides (${ignoredEnvOverrides.join(", ")}); using the config file or default value`;
}

/**
 * Empty counts as unset: `FOO=` blanks a variable, and `??` would let "" beat
 * the file. src/runtime-paths.ts keeps its own copy (it cannot import this).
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

/**
 * The environment's override of config.json's top-level `key`, else the
 * file's value. The file's key is read either way: the unknown-key warning
 * (`unknownConfigKeys`) counts a key as known when it is read, and
 * `envVar(name) ?? file.key` skips that read whenever the variable is set
 * (`tests/config.test.ts` refuses that form).
 */
export function envOr(name: string, file: Record<string, unknown>, key: string): unknown {
  const fromFile = file[key];
  return envVar(name) ?? fromFile;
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
