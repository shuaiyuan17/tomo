import { homedir } from "node:os";
import { z } from "zod";
import { extraPathSchema } from "../config-group-sandbox.js";
import { block, boolLike, validated } from "./validate.js";
import { isRetiredGatewayModel, retireGateway } from "./retired.js";
import { expandTilde } from "./paths.js";

/** `act` false (shadow) only records findings; true closes the loop (src/memory/close.ts). */
interface MemoryVerifyConfig { enabled: boolean; model: string; act: boolean }

const DEFAULT_MEMORY_VERIFY: MemoryVerifyConfig = { enabled: true, model: "sonnet", act: false };

/**
 * `storeGuard`: a direct file write to `memory/**\/*.md` is refused
 * (`enforce`), logged (`warn`) or ignored (`off`). `contentFileRoots`: extra
 * folders `content_file` may read. `verify`: the nightly check.
 */
export interface MemoryConfig { storeGuard: "enforce" | "warn" | "off"; contentFileRoots: string[]; verify: MemoryVerifyConfig }

function parseMemoryVerifyConfig(raw: unknown): MemoryVerifyConfig {
  const entry = block("memory.verify", raw);
  const model = validated("memory.verify.model", z.string().trim().min(1, "expected a model alias or id"), entry.model, DEFAULT_MEMORY_VERIFY.model) as string;
  if (isRetiredGatewayModel(model)) retireGateway(`memory.verify.model "${model}" (using ${DEFAULT_MEMORY_VERIFY.model})`);
  return {
    enabled: validated("memory.verify.enabled", boolLike, entry.enabled, DEFAULT_MEMORY_VERIFY.enabled),
    model: isRetiredGatewayModel(model) ? DEFAULT_MEMORY_VERIFY.model : model,
    act: validated("memory.verify.act", boolLike, entry.act, DEFAULT_MEMORY_VERIFY.act),
  };
}

export function parseMemoryConfig(raw: unknown): MemoryConfig {
  const entry = block("memory", raw);
  return {
    verify: parseMemoryVerifyConfig(entry.verify),
    storeGuard: validated("memory.storeGuard", z.enum(["enforce", "warn", "off"]), entry.storeGuard, "enforce"),
    contentFileRoots: (validated("memory.contentFileRoots", z.array(extraPathSchema), entry.contentFileRoots, []) as string[])
      .map((p) => expandTilde(p, homedir())),
  };
}
