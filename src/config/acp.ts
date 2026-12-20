import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { extraPathSchema } from "../config-group-sandbox.js";
import { block, boolLike, issues, validated } from "./validate.js";

/**
 * One agent CLI an `acp` task can run on: started as `command args` with
 * `env` added, speaking ACP v1 on stdio. It signs in and talks to its vendor
 * itself; Tomo never handles its credentials.
 */
export interface AcpAgentConfig {
  /** The executable (an absolute path is safest: the daemon's PATH may be short). Never `npx`. */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** What the owner sees (the web UI's label for the task). */
  label: string;
  /**
   * Session config options set after every session/new and session/resume
   * and checked against what the agent reports back; a turn never runs
   * when one did not take (the sandbox mode is the fence).
   */
  sessionOptions: Record<string, string>;
}

export interface AcpConfig {
  enabled: boolean;
  agents: Record<string, AcpAgentConfig>;
  /** Directories a task's `cwd` may be in (absolute, `~/` expanded). Empty: only the task's own scratch directory. */
  roots: string[];
}

/**
 * The built-in entries. Codex (codex-acp): its sandbox mode is pinned; the
 * agent's own default mode approves escalations by itself. Antigravity
 * (Google's `agy acp`): read-only, its arguments and mode fixed
 * (acpFenceProblem); what else fences it is in src/agent/acp/antigravity.ts.
 */
export const DEFAULT_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  codex: {
    command: "codex-acp",
    args: [],
    env: { INITIAL_AGENT_MODE: "workspace-write" },
    label: "Codex",
    sessionOptions: { mode: "workspace-write" },
  },
  antigravity: {
    command: "agy",
    args: ["acp", "--sandbox", "--disable-telemetry"],
    // The CLI replaces its own executable in the background otherwise: the version checked is the version that runs.
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    label: "Antigravity",
    sessionOptions: { mode: "default" },
  },
};

/** Which vendor's CLI an entry is, by its name or its executable: each has a fence of its own. Undefined: one Tomo does not know. */
export function acpAgentKind(name: string, agent: Pick<AcpAgentConfig, "command">): "codex" | "antigravity" | undefined {
  if (name === "antigravity" || /(^|\/)(agy|antigravity)[^/]*$/i.test(agent.command)) return "antigravity";
  if (name === "codex" || /(^|\/)codex-acp$/.test(agent.command)) return "codex";
  return undefined;
}

/** Codex modes whose sandbox Codex keeps by itself (its other modes approve escalations without asking). */
const CODEX_FENCED_MODES = ["read-only", "workspace-write"];

/**
 * Why an agent entry would run without its sandbox fence, or undefined.
 * Every agent pins at least one session option (its sandbox mode); a Codex
 * agent (named codex, or started through codex-acp) pins a mode Codex keeps
 * a sandbox in. Antigravity's arguments are the built-in ones and nothing
 * else (`--dangerously-skip-permissions`, `--add-dir`, `--gemini-dir` and
 * others each open the fence), its mode is `default` (`accept-edits` and
 * `auto` approve steps without asking), and no variable of the CLI's own
 * can be set besides the built-in one.
 */
function acpFenceProblem(name: string, agent: AcpAgentConfig): string | undefined {
  if (Object.keys(agent.sessionOptions).length === 0) return "pins no sessionOptions (its sandbox mode), so nothing fences it";
  const kind = acpAgentKind(name, agent);
  if (kind === "antigravity") {
    const d = DEFAULT_ACP_AGENTS.antigravity!;
    if (agent.args.length !== d.args.length || agent.args.some((a, i) => a !== d.args[i])) {
      return `args must be ${JSON.stringify(d.args)} for Antigravity (leave them out): other arguments can open its sandbox`;
    }
    if (agent.sessionOptions.mode !== d.sessionOptions.mode) {
      return "sessionOptions.mode must be default for Antigravity: its other modes approve steps without asking";
    }
    const own = Object.keys(agent.env).find((k) => /^(AGY|ANTIGRAVITY|GEMINI|JETSKI)_/i.test(k) && !Object.hasOwn(d.env, k));
    if (own) return `env must not set ${own} for Antigravity: the CLI's own variables can change its sandbox or sign-in`;
  }
  if (kind === "codex" && !CODEX_FENCED_MODES.includes(agent.sessionOptions.mode ?? "")) {
    return `sessionOptions.mode must be ${CODEX_FENCED_MODES.join(" or ")} for Codex: its other modes approve steps outside the sandbox on their own`;
  }
  return undefined;
}

/** Field by field; an agent entry merges over the built-in one of its name (its env and sessionOptions key by key). */
export function parseAcpConfig(raw: unknown): AcpConfig {
  const entry = block("acp", raw);
  const agentSchema = z.strictObject({
    command: z.string().trim().min(1).refine((c) => !/(^|\/)npx$/.test(c), "npx would fetch and run the newest package on every start; install the agent and name its executable").optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    label: z.string().trim().min(1).max(40).optional(),
    sessionOptions: z.record(z.string().min(1), z.string().min(1)).optional(),
  });
  const agents: Record<string, AcpAgentConfig> = {};
  for (const [name, d] of Object.entries(DEFAULT_ACP_AGENTS)) agents[name] = { ...d, args: [...d.args], env: { ...d.env }, sessionOptions: { ...d.sessionOptions } };
  const given = validated("acp.agents", z.record(z.string(), z.unknown()), entry.agents, {});
  for (const [name, value] of Object.entries(given)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      issues.push(`acp.agents: "${name}" is not a valid agent name (lowercase letters, digits, -) (left out)`);
      continue;
    }
    const parsed = validated(`acp.agents.${name}`, agentSchema, value, undefined);
    if (!parsed) continue;
    // An entry of another name that starts agy gets Antigravity's fixed parts.
    const base = agents[name] ?? (parsed.command && acpAgentKind(name, { command: parsed.command }) === "antigravity" ? DEFAULT_ACP_AGENTS.antigravity : undefined);
    if (!base && !parsed.command) {
      issues.push(`acp.agents.${name}: needs a "command" (left out)`);
      continue;
    }
    const merged: AcpAgentConfig = {
      command: parsed.command ?? base!.command,
      args: parsed.args ?? base?.args ?? [],
      env: { ...base?.env, ...parsed.env },
      label: parsed.label ?? base?.label ?? name,
      sessionOptions: { ...base?.sessionOptions, ...parsed.sessionOptions },
    };
    const fence = acpFenceProblem(name, merged);
    if (fence) {
      issues.push(`acp.agents.${name}: ${fence} (left out)`);
      delete agents[name];
      continue;
    }
    agents[name] = merged;
  }
  return {
    enabled: validated("acp.enabled", boolLike, entry.enabled, false),
    agents,
    roots: (validated("acp.roots", z.array(extraPathSchema), entry.roots, []) as string[])
      .map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p).replace(/\/+$/, "")),
  };
}
