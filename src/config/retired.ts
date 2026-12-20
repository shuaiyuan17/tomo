/**
 * Settings that are accepted but do nothing, found in the config file or the
 * environment. Not a startup blocker (an old config must keep starting); the
 * daemon logs one warning at startup.
 *
 * `maxTurns` / `subsessions.maxTurns` / `TOMO_MAX_TURNS`: no session passes a
 * per-turn tool-round cap. A cap cuts long turns short, and its 75%/90%
 * reminders read to the model as "this whole task is out of turns". Runaway
 * work is bounded by the query timeout and, for a task, by the active-hours
 * cap, the quota gate and the no-progress / failed-turn pauses.
 *
 * `subsessions.ownerMessages: "direct"`: every task's words go through the
 * session that started it ("via-main"), whatever the setting says. "via-main"
 * is accepted silently.
 *
 * `litellm` / `TOMO_LITELLM_BASE_URL` / `TOMO_LITELLM_API_KEY` /
 * `TOMO_LITELLM_MODE`: there is no LiteLLM gateway. The block is not read (so
 * it cannot be invalid), and every model call goes to Anthropic. A
 * `provider/model` id only the proxy could serve (`chatgpt/gpt-5.5`) is not
 * used either: as the default `model` it is replaced by DEFAULT_MODEL; as a
 * `sessionModelOverrides` entry or `subsessions.defaultModel` it is dropped,
 * so that session or task runs on the default; as `lcm.forceCompactModel` it
 * is replaced by that setting's default. The file itself is left as it is.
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
