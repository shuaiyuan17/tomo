import * as p from "@clack/prompts";
import { resolveModelName, sameModel } from "../../models.js";
import { modelLabel, MODELS } from "./shared.js";

const CUSTOM_MODEL = "__custom_model__";

/** `acceptProviderModel`: see resolveModelName. Without it only Claude models are taken. */
export async function promptForModel(message: string, current?: string, acceptProviderModel?: (model: string) => boolean): Promise<string | null> {
  const seenModelValues = new Set<string>();

  const options = [
    ...Object.entries(MODELS)
      .filter(([, full]) => {
        if (seenModelValues.has(full)) return false;
        seenModelValues.add(full);
        return true;
      })
      .map(([short, full]) => ({
        value: full,
        label: `${short} — ${modelLabel(full)}`,
        hint: current !== undefined && sameModel(full, current) ? "current" : undefined,
      })),
    {
      value: CUSTOM_MODEL,
      label: "Custom model ID",
      hint: "e.g. claude-sonnet-5-6",
    },
  ];

  const choice = await p.select({ message, options });

  if (p.isCancel(choice)) return null;
  if (choice !== CUSTOM_MODEL) return choice as string;

  const custom = await p.text({
    message: "Model ID",
    placeholder: "claude-sonnet-5-6",
    validate: (value) => (resolveModelName(String(value ?? ""), acceptProviderModel) ? undefined : "Use a Claude alias or model ID."),
  });

  if (p.isCancel(custom)) return null;
  return resolveModelName(custom as string, acceptProviderModel);
}
