/**
 * The one agent and one environment every cloud-hosted task runs on.
 * Created once, then reused: the agent is updated in place (a new version)
 * when its prompt or tools change, never created again; each session picks
 * its own model through `agent_with_overrides`. Their ids live in a small
 * JSON file next to the task table.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BetaManagedAgentsCustomToolParams } from "@anthropic-ai/sdk/resources/beta/agents/agents";
import { writeJsonAtomicSync } from "../../fs-utils.js";
import { log } from "../../logger.js";
import type { ManagedApi } from "./api.js";

export interface ManagedProvisionState {
  /** This install's random id, put on every session it creates (metadata.tomoInstall). */
  installId?: string;
  agentId?: string;
  agentVersion?: number;
  /** Hash of what the agent was last created or updated with. */
  agentHash?: string;
  environmentId?: string;
}

export interface ProvisionedAgent {
  agentId: string;
  agentVersion: number;
  environmentId: string;
}

export interface AgentSpec {
  system: string;
  customTools: BetaManagedAgentsCustomToolParams[];
  /** The agent's own model (sessions override it). */
  model: string;
}

export const AGENT_NAME = "tomo-task";
export const ENVIRONMENT_NAME = "tomo-tasks";

/**
 * The agent's tools: the built-in toolset (bash, files, web) plus the task_*
 * custom tools. `always_allow`: the sandbox holds no credential and is thrown
 * away with the session, so there is nothing a call could take that the
 * brief did not already hand over; an ask would only stall an unattended run.
 */
export function agentParams(spec: AgentSpec) {
  return {
    name: AGENT_NAME,
    description: "A long-running Tomo task (a sub-session) in a cloud sandbox.",
    model: spec.model,
    system: spec.system,
    tools: [
      { type: "agent_toolset_20260401" as const, default_config: { enabled: true, permission_policy: { type: "always_allow" as const } } },
      ...spec.customTools,
    ],
    metadata: { tomo: "subsession" },
  };
}

function hashSpec(spec: AgentSpec): string {
  return createHash("sha256").update(JSON.stringify(agentParams(spec))).digest("hex").slice(0, 16);
}

export class ManagedProvisioner {
  private pending: Promise<ProvisionedAgent> | undefined;

  constructor(private readonly path: string) {}

  read(): ManagedProvisionState {
    if (!existsSync(this.path)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, unknown>;
      return {
        ...(typeof raw.agentId === "string" ? { agentId: raw.agentId } : {}),
        ...(typeof raw.agentVersion === "number" ? { agentVersion: raw.agentVersion } : {}),
        ...(typeof raw.agentHash === "string" ? { agentHash: raw.agentHash } : {}),
        ...(typeof raw.environmentId === "string" ? { environmentId: raw.environmentId } : {}),
        ...(typeof raw.installId === "string" ? { installId: raw.installId } : {}),
      };
    } catch (err) {
      // Unreadable: start over. The worst case is one more agent and environment in the Console.
      log.warn({ err, path: this.path }, "Managed agents state unreadable; provisioning afresh");
      return {};
    }
  }

  private write(state: ManagedProvisionState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeJsonAtomicSync(this.path, state);
  }

  /** This install's id (made and saved on first use). */
  installId(): string {
    const state = this.read();
    if (state.installId) return state.installId;
    state.installId = randomUUID();
    this.write(state);
    return state.installId;
  }

  /** The agent and environment, created or brought up to date. One at a time: concurrent starts share it. */
  ensure(api: ManagedApi, spec: AgentSpec): Promise<ProvisionedAgent> {
    if (!this.pending) {
      this.pending = this.provision(api, spec).finally(() => { this.pending = undefined; });
    }
    return this.pending;
  }

  private async provision(api: ManagedApi, spec: AgentSpec): Promise<ProvisionedAgent> {
    const state = this.read();
    const hash = hashSpec(spec);
    if (!state.environmentId) {
      const env = await api.createEnvironment({
        name: ENVIRONMENT_NAME,
        description: "Cloud sandboxes for Tomo tasks.",
        config: { type: "cloud", networking: { type: "unrestricted" } },
        metadata: { tomo: "subsession" },
      });
      state.environmentId = env.id;
      this.write(state);
      log.info({ environmentId: env.id }, "Managed agents: environment created");
    }
    if (!state.agentId) {
      const agent = await api.createAgent(agentParams(spec));
      Object.assign(state, { agentId: agent.id, agentVersion: agent.version, agentHash: hash });
      this.write(state);
      log.info({ agentId: agent.id, version: agent.version }, "Managed agents: agent created");
    } else if (state.agentHash !== hash || state.agentVersion === undefined) {
      const agent = await api.updateAgent(state.agentId, agentParams(spec));
      Object.assign(state, { agentVersion: agent.version, agentHash: hash });
      this.write(state);
      log.info({ agentId: agent.id, version: agent.version }, "Managed agents: agent updated");
    }
    return { agentId: state.agentId!, agentVersion: state.agentVersion!, environmentId: state.environmentId };
  }
}
