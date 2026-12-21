import { z } from "zod";
import { DEFAULT_MODEL } from "../models.js";
import { isGroupSessionKey, isSpaceSessionKey } from "../sessions/keys.js";
import { isListedProviderModel, isProviderModelId, OPENCODE_RUNTIME_OFF, type OpencodeRuntimeConfig } from "../runtime/model-ref.js";
import { block, boolLike, envVar, validated } from "./validate.js";
import { isRetiredGatewayModel, retireGateway } from "./retired.js";

/** The reasoning-effort levels the Agent SDK accepts (`EffortLevel` in
 *  @anthropic-ai/claude-agent-sdk `sdk.d.ts`). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const effortSchema = z.enum(EFFORT_LEVELS);

/**
 * `runtimes.opencode`: off by default. `models` lists the `provider/model` ids
 * the owner's conversation, tasks and (with `groups` on) groups may name;
 * otherwise such an id is retired (`retiredConfigKeys`).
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
  /** Kept only on the owner's key (known after the owner resolves) and, with `groups` on, on a group's. */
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
    if (key === ownerKey || isSpaceSessionKey(key) || (settings.runtimes.opencode.groups && isGroupSessionKey(key))) settings.sessionModelOverrides[key] = override;
    else retireGateway(`sessionModelOverrides.${key} "${override}"`);
  }
}
