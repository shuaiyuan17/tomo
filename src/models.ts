/**
 * The 5.5 and 5.6 families and Fable 5.2 are natively 1M (per the bundled Claude Code
 * registry), so ids carry no `[1m]` tag. A tagged id in old config or records
 * is accepted and returned untagged (normalizeModelId); nothing rewrites the
 * file. Any other direct id is accepted as is.
 */
export const DEFAULT_MODEL = "claude-opus-5-6";

export const MODEL_ALIASES: Record<string, string> = {
  "opus": DEFAULT_MODEL,
  // The -1m aliases keep `/model opus-1m` and stored aliases working; every
  // model here is 1M already.
  "opus-1m": DEFAULT_MODEL,
  "sonnet": "claude-sonnet-5-6",
  "sonnet-1m": "claude-sonnet-5-6",
  "haiku": "claude-haiku-5-5",
  "fable": "claude-fable-5-2",
};

/** Natively 1M models: a `[1m]` tag on these ids changes nothing and is dropped. */
const NATIVE_1M_MODELS: ReadonlySet<string> = new Set([
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
]);

const MODEL_LABELS: Record<string, string> = {
  "claude-opus-5-6": "Opus 5.6 (default)",
  "claude-sonnet-5-6": "Sonnet 5.6 (fast)",
  "claude-haiku-5-5": "Haiku 5.5 (cheapest)",
  "claude-fable-5-2": "Fable 5.2 (most capable, priciest)",
  // Older ids: not offered, but labelled when a config uses them.
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-fable-5-1": "Fable 5.1 (older)",
  "claude-sonnet-5": "Sonnet 5",
  "claude-sonnet-5[1m]": "Sonnet 5 1M",
  "claude-opus-5": "Opus 5",
  "claude-opus-5[1m]": "Opus 5 1M",
  "claude-opus-4-8": "Opus 4.8",
  "claude-opus-4-8[1m]": "Opus 4.8 1M",
  "claude-haiku-4-5": "Haiku 4.5",
};

/** The models the pickers offer (`tomo init`, `tomo config`), default first. */
export const PICKER_MODELS: ReadonlyArray<{ id: string; label: string; hint: string }> = [
  { id: DEFAULT_MODEL, label: "Claude Opus 5.6", hint: "1M context — recommended" },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", hint: "1M context, faster and cheaper" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "1M context, cheapest" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", hint: "1M context, most capable, highest price" },
];

/** Older models whose tag changed the context (`claude-sonnet-5[1m]`) keep it. */
export function normalizeModelId(model: string): string {
  const [, untagged] = /^(.*)\[1m\]$/i.exec(model) ?? [];
  return untagged !== undefined && NATIVE_1M_MODELS.has(untagged) ? untagged : model;
}

/** Alias resolved, redundant `[1m]` dropped; anything refused comes back unchanged. */
export function canonicalModelId(model: string): string {
  return resolveModelName(model) ?? model;
}

/** Whether two stored model names (aliases or ids) name the same model. */
export function sameModel(a: string, b: string): boolean {
  return canonicalModelId(a) === canonicalModelId(b);
}

const DIRECT_MODEL_RE = /^[a-z0-9][a-z0-9._:-]*(?:\[[a-z0-9_-]+\])?$/i;

function isKnownClaudeModel(model: string): boolean {
  return Object.values(MODEL_ALIASES).includes(model);
}

function isDirectModelName(model: string): boolean {
  return DIRECT_MODEL_RE.test(model);
}

/** `acceptProviderModel`: whether a non-Claude name is a `provider/model` id to take; by default none is. */
export function resolveModelName(input: string, acceptProviderModel: (model: string) => boolean = () => false): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const alias = MODEL_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;

  if (isKnownClaudeModel(trimmed)) return trimmed;
  if (isDirectModelName(trimmed)) return normalizeModelId(trimmed);

  return acceptProviderModel(trimmed) ? trimmed : null;
}

export function modelLabel(model: string): string {
  return MODEL_LABELS[model] ?? MODEL_LABELS[normalizeModelId(model)] ?? model;
}

/**
 * The `thinking` option for a model with adaptive thinking (Sonnet/Opus 4.6
 * and later), else undefined (the SDK's default). Claude 5 and later refuse
 * a request that turns thinking off, so every query Tomo starts on such a
 * model, side calls included, sends this rather than leaving it to the SDK.
 * `display` is the only knob: `"omitted"` empties thinking blocks;
 * `"summarized"` gives the readable summaries `showThinking` needs.
 */
export function adaptiveThinkingFor(
  model: string,
  showThinking: boolean,
): { type: "adaptive"; display: "summarized" | "omitted" } | undefined {
  const base = canonicalModelId(model).replace(/\[[^\]]+\]$/, "");
  const adaptive =
    /^claude-sonnet-(?:4-(?:[6-9]|\d{2,})|[5-9](?:-\d+)?|\d{2,}(?:-\d+)?)$/.test(base) ||
    /^claude-opus-(?:4-(?:[6-9]|\d{2,})|[5-9](?:-\d+)?|\d{2,}(?:-\d+)?)$/.test(base);
  return adaptive ? { type: "adaptive", display: showThinking ? "summarized" : "omitted" } : undefined;
}
