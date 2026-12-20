import { homedir } from "node:os";
import { z } from "zod";
import { extraPathSchema } from "../config-group-sandbox.js";
import { block, boolLike, validated } from "./validate.js";
import { isRetiredGatewayModel, retireGateway } from "./retired.js";
import { expandTilde } from "./paths.js";

/**
 * `act`: false (shadow) records the findings and nothing else; true closes
 * the loop: the daily memory pass lists them, `memory_check_resolve` closes
 * them, an urgent one is noted at once, and the weekly upkeep gets a health
 * line instead of its `said` list (src/memory/close.ts).
 */
export interface MemoryVerifyConfig { enabled: boolean; model: string; act: boolean }

export const DEFAULT_MEMORY_VERIFY: MemoryVerifyConfig = { enabled: true, model: "sonnet", act: false };

/**
 * `storeGuard`: what happens to a direct file write to `memory/**\/*.md`
 * (src/agent/memory-store-guard.ts): `enforce` (default) refuses it, pointing
 * to the memory tools; `warn` allows it and logs the session, tool and path;
 * `off` does nothing. `contentFileRoots`: folders, besides the workspace's
 * `tmp/`, that memory_write's `content_file` may read from (absolute or `~/`,
 * src/memory/content-file.ts). `verify`: the nightly memory check
 * (src/memory/verify.ts): `enabled` (default true), `model` (default
 * "sonnet"), `act` (default false: shadow; true puts its findings in front of
 * the owner's DM, src/memory/close.ts).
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
