import { z } from "zod";
import { DEFAULT_MODEL } from "../models.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { isListedProviderModel, isProviderModelId, OPENCODE_RUNTIME_OFF, type OpencodeRuntimeConfig } from "../runtime/model-ref.js";
import { block, boolLike, envVar, validated } from "./validate.js";
import { isRetiredGatewayModel, retireGateway } from "./retired.js";

/** The reasoning-effort levels the Agent SDK accepts (`EffortLevel` in
 *  @anthropic-ai/claude-agent-sdk `sdk.d.ts`). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const effortSchema = z.enum(EFFORT_LEVELS);

/**
 * Agent runtimes besides Claude. `opencode`: off by default. File key
 * `runtimes: { opencode: { enabled?, models?, groups? } }`; `models` lists the
 * `provider/model` ids the owner's conversation, a task or
 * `subsessions.defaultModel` may name, and, with `groups` on (off by
 * default), a group's conversation. While it is off, or for an id that is
 * not listed, a `provider/model` id is retired as before (see
 * `retiredConfigKeys`).
 */
export interface RuntimesConfig { opencode: OpencodeRuntimeConfig }

/** Field by field: one bad value falls back alone. A list with an entry that
 *  is not a `provider/model` id is refused whole: no model is offered. */
function parseRuntimesConfig(raw: unknown): RuntimesConfig {
  const entry = block("runtimes.opencode", block("runtimes", raw).opencode);
  return {
    opencode: {
      enabled: validated("runtimes.opencode.enabled", boolLike, entry.enabled, OPENCODE_RUNTIME_OFF.enabled),
      models: validated("runtimes.opencode.models",
        z.array(z.string().refine(isProviderModelId, "expected provider/model ids")), entry.models, [...OPENCODE_RUNTIME_OFF.models]),
      groups: validated("runtimes.opencode.groups", boolLike, entry.groups, false),
    },
  };
}

interface ModelSettings {
  runtimes: RuntimesConfig;
  model: string;
  sessionModelOverrides: Record<string, string>;
  /**
   * Overrides naming a model the OpenCode runtime lists: kept only on the
   * owner's key, which is not known until the owner is resolved, and, with
   * `runtimes.opencode.groups` on, on a group's key (`keepListedOverrides`).
   */
  listedOverrides: Array<[key: string, override: string]>;
}

/** `runtimes`, `model` (or CLAUDE_MODEL) and `sessionModelOverrides`, with LiteLLM-only ids retired. */
export function parseModelSettings(file: Record<string, unknown>): ModelSettings {
  const runtimes = parseRuntimesConfig(file.runtimes);
  const configuredModel = validated(
    "model (CLAUDE_MODEL)",
    z.string().min(1, "expected a non-empty model name"),
    envVar("CLAUDE_MODEL") ?? file.model,
    DEFAULT_MODEL,
  );
  const model = isRetiredGatewayModel(configuredModel) ? DEFAULT_MODEL : configuredModel;
  if (model !== configuredModel) retireGateway(`model "${configuredModel}" (using ${DEFAULT_MODEL})`);
  const sessionModelOverrides: Record<string, string> = {};
  const listedOverrides: Array<[key: string, override: string]> = [];
  for (const [key, override] of Object.entries(validated("sessionModelOverrides", z.record(z.string(), z.string()), file.sessionModelOverrides, {}))) {
    if (isListedProviderModel(override, runtimes.opencode)) listedOverrides.push([key, override]);
    else if (isRetiredGatewayModel(override)) retireGateway(`sessionModelOverrides.${key} "${override}"`);
    else sessionModelOverrides[key] = override;
  }
  return { runtimes, model, sessionModelOverrides, listedOverrides };
}

/** Add the listed overrides that may stay into `sessionModelOverrides`; retire the rest. */
export function keepListedOverrides(settings: ModelSettings, ownerKey: string | undefined): void {
  for (const [key, override] of settings.listedOverrides) {
    if (key === ownerKey || (settings.runtimes.opencode.groups && isGroupSessionKey(key))) settings.sessionModelOverrides[key] = override;
    else retireGateway(`sessionModelOverrides.${key} "${override}"`);
  }
}
