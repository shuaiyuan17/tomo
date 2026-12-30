import { z } from "zod";
import { isListedProviderModel, type OpencodeRuntimeConfig } from "../runtime/model-ref.js";
import { block, boolLike, positiveInt, validated } from "./validate.js";
import { isRetiredGatewayModel, RETIRED_DIRECT, retireGateway, retireKey } from "./retired.js";

export interface SubsessionConfig {
  /** Off: no task tools, no task turns; existing task records are left alone. */
  enabled: boolean;
  /** Tasks working on their own at once; more wait as queued. Not a process cap:
   *  a waiting or finished task still answers a message. Default 2. */
  maxRunning: number;
  /** Of those, how many one project's tasks may be; its others wait as queued while
   *  other conversations' tasks start. Default 2. */
  maxRunningPerProject: number;
  /** Tasks not yet finished, cancelled or failed; task_spawn refuses beyond it. Default 5. */
  maxOpen: number;
  /** Of those, how many one project may hold (never the ones kept for the main conversation). Default 5. */
  maxOpenPerProject: number;
  /** `CLAUDE_CODE_AUTO_COMPACT_WINDOW` for a task (at least 100000). Null: the SDK's default. Tomo never compacts a task for size. */
  maxContextTokens: number | null;
  /** Model for a task that names none; unset follows `model`. */
  defaultModel: string | null;
  /** How the owning session sees the owner ↔ task conversation: `turn` (a
   *  silent turn after each round) or `note` (with its next turn). Default turn. */
  mirror: "turn" | "note";
  /** Active hours on its own, since the owner's last word, before it pauses. 0: no cap. Default 24. */
  maxActiveHours: number;
  /** Pause a task's own turns at this share of the fuller quota window (5-hour or weekly). Default 85. */
  quotaPauseAtPct: number;
  /** An idle task with a big, still-warm context is brought once to the owning session, which decides on task_compact. */
  idleCompact: IdleCompactConfig;
}

export interface IdleCompactConfig {
  enabled: boolean;
  /** Minutes after a task's last turn; more than 0 and less than 60 (the prompt cache's lifetime). */
  idleMinutes: number;
  /** The last known context reading (never an estimate) must be at least this. */
  minTokens: number;
}

export const DEFAULT_IDLE_COMPACT: IdleCompactConfig = { enabled: true, idleMinutes: 55, minTokens: 150_000 };

/** The smallest auto-compact window the CLI accepts (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`). */
const MIN_AUTO_COMPACT_WINDOW = 100_000;

export const DEFAULT_SUBSESSIONS: SubsessionConfig = {
  enabled: true,
  maxRunning: 2,
  maxRunningPerProject: 2,
  maxOpen: 5,
  maxOpenPerProject: 5,
  maxContextTokens: null,
  defaultModel: null,
  mirror: "turn",
  maxActiveHours: 24,
  quotaPauseAtPct: 85,
  idleCompact: DEFAULT_IDLE_COMPACT,
};

/** Field by field: one bad value falls back alone. */
export function parseSubsessionConfig(raw: unknown, opencode: OpencodeRuntimeConfig): SubsessionConfig {
  const entry = block("subsessions", raw);
  if (entry.maxTurns !== undefined && entry.maxTurns !== null) retireKey("subsessions.maxTurns");
  // Still checked, so a typo is reported; the value itself is not used.
  if (validated(RETIRED_DIRECT, z.enum(["via-main", "direct"]), entry.ownerMessages, "via-main") === "direct") retireKey(RETIRED_DIRECT);
  const configuredDefaultModel = validated("subsessions.defaultModel", z.string().trim().min(1, "expected a model name").nullable(),
    entry.defaultModel ?? null, DEFAULT_SUBSESSIONS.defaultModel);
  // A LiteLLM-only model is dropped, so tasks follow `model` (see `retiredConfigKeys`),
  // unless the OpenCode runtime is set up to serve it.
  const defaultModel = configuredDefaultModel !== null && isRetiredGatewayModel(configuredDefaultModel)
    && !isListedProviderModel(configuredDefaultModel, opencode) ? null : configuredDefaultModel;
  if (defaultModel !== configuredDefaultModel) retireGateway(`subsessions.defaultModel "${configuredDefaultModel}"`);
  return {
    enabled: validated("subsessions.enabled", boolLike, entry.enabled, DEFAULT_SUBSESSIONS.enabled),
    maxRunning: validated("subsessions.maxRunning", positiveInt, entry.maxRunning, DEFAULT_SUBSESSIONS.maxRunning),
    maxRunningPerProject: validated("subsessions.maxRunningPerProject", positiveInt, entry.maxRunningPerProject, DEFAULT_SUBSESSIONS.maxRunningPerProject),
    maxOpen: validated("subsessions.maxOpen", positiveInt, entry.maxOpen, DEFAULT_SUBSESSIONS.maxOpen),
    maxOpenPerProject: validated("subsessions.maxOpenPerProject", positiveInt, entry.maxOpenPerProject, DEFAULT_SUBSESSIONS.maxOpenPerProject),
    // The CLI ignores a CLAUDE_CODE_AUTO_COMPACT_WINDOW under 100000.
    maxContextTokens: validated("subsessions.maxContextTokens",
      z.coerce.number().finite().min(MIN_AUTO_COMPACT_WINDOW, `expected at least ${MIN_AUTO_COMPACT_WINDOW} tokens`).transform(Math.floor),
      entry.maxContextTokens, DEFAULT_SUBSESSIONS.maxContextTokens),
    defaultModel,
    mirror: validated("subsessions.mirror", z.enum(["turn", "note"]), entry.mirror, DEFAULT_SUBSESSIONS.mirror),
    maxActiveHours: validated("subsessions.maxActiveHours", z.number().finite().min(0), entry.maxActiveHours, DEFAULT_SUBSESSIONS.maxActiveHours),
    quotaPauseAtPct: validated("subsessions.quotaPauseAtPct", z.number().finite().gt(0).max(100), entry.quotaPauseAtPct, DEFAULT_SUBSESSIONS.quotaPauseAtPct),
    idleCompact: parseIdleCompact(entry.idleCompact),
  };
}

/** Field by field: one bad value falls back alone. */
function parseIdleCompact(raw: unknown): IdleCompactConfig {
  const entry = block("subsessions.idleCompact", raw);
  return {
    enabled: validated("subsessions.idleCompact.enabled", boolLike, entry.enabled, DEFAULT_IDLE_COMPACT.enabled),
    // Under 60: past the prompt cache's hour, a compact costs as much as the turn it would save.
    idleMinutes: validated("subsessions.idleCompact.idleMinutes", z.number().finite().gt(0).lt(60), entry.idleMinutes, DEFAULT_IDLE_COMPACT.idleMinutes),
    minTokens: validated("subsessions.idleCompact.minTokens", positiveInt, entry.minTokens, DEFAULT_IDLE_COMPACT.minTokens),
  };
}
