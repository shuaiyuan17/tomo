/**
 * Settings accepted but ignored, from the file or the environment; one
 * startup warning, never a blocker. `maxTurns` (and its task and env forms):
 * a per-turn cap's reminders read as "the whole task is out of turns", and
 * runaway work is bounded otherwise. `subsessions.ownerMessages: "direct"`:
 * always via the starting session. `litellm` and its env vars: there is no
 * gateway; a `provider/model` id only it could serve is replaced by the
 * default or dropped, the file left as it is.
 */
const retiredKeys: string[] = [];
export const retiredConfigKeys: readonly string[] = retiredKeys;
export const retireKey = (key: string): void => { retiredKeys.push(key); };

export const RETIRED_DIRECT = "subsessions.ownerMessages";
/** Retired LiteLLM gateway settings that are set (a subset of `retiredKeys`). */
const retiredGateway: string[] = [];
export const RETIRED_GATEWAY_ENV = ["TOMO_LITELLM_BASE_URL", "TOMO_LITELLM_API_KEY", "TOMO_LITELLM_MODE"] as const;
export const retireGateway = (key: string): void => { retiredKeys.push(key); retiredGateway.push(key); };

/** A LiteLLM `provider/model` id (`chatgpt/gpt-5.5`): no Claude model id has a slash. */
export function isRetiredGatewayModel(model: string): boolean {
  return /^[a-z][a-z0-9_-]*\/\S+$/i.test(model.trim());
}

/** The startup warning for `retiredConfigKeys`, or undefined when none is set. */
export function retiredConfigNotice(): string | undefined {
  if (retiredKeys.length === 0) return undefined;
  const maxTurns = retiredKeys.filter((k) => k !== RETIRED_DIRECT && !retiredGateway.includes(k));
  return [
    ...(retiredGateway.length > 0 ? [`LiteLLM gateway support was removed; these settings are ignored and model calls go directly to Anthropic (ignoring ${retiredGateway.join(", ")})`] : []),
    ...(maxTurns.length > 0 ? [`maxTurns is no longer used; turns are not capped (ignoring ${maxTurns.join(", ")})`] : []),
    ...(retiredKeys.includes(RETIRED_DIRECT) ? [`${RETIRED_DIRECT} "direct" is no longer supported; sub-session messages go through the main conversation ("via-main")`] : []),
  ].join("; ");
}
