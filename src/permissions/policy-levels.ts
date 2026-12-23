import { GROUP_POLICY_PRESETS, groupPolicyProblems, policySettings, type GroupPolicyEntry, type PolicySettings, type PresetSettings } from "./policy-config.js";

/**
 * How the web page speaks of a group's policy: three levels, and what a save
 * opens that the owner must confirm. Pure; the page and the daemon both ask.
 * `work` has no level: its limits are `sandboxed`'s.
 */
export type PolicyLevel = "basic" | "mac" | "me";
export const POLICY_LEVELS: readonly PolicyLevel[] = ["basic", "mac", "me"];

export function policyLevel(entry: GroupPolicyEntry): PolicyLevel {
  if (entry.preset === "owner") return "me";
  return policySettings(entry).shell === "unsandboxed" ? "mac" : "basic";
}

/**
 * The level plus what differs from it, so a setting left out falls back to the
 * closed value, never a preset's open one. An entry the check refuses comes
 * back as it is.
 */
export function canonicalPolicy(entry: GroupPolicyEntry): GroupPolicyEntry {
  const kept = keptAtAnyLevel(entry);
  if (groupPolicyProblems(entry).some((p) => p.settings.length === 2)) return entry;
  const level = policyLevel(entry);
  if (level === "me") return { preset: "owner", ...kept };
  const preset = level === "mac" ? "unsandboxed" : entry.preset === "work" || entry.preset === "qa" ? entry.preset : undefined;
  return { ...(preset ? { preset } : {}), ...settingsBeyond(policySettings(entry), GROUP_POLICY_PRESETS[preset ?? "sandboxed"]), ...kept };
}

/** Spending, the model and strict delivery ride along at any level, the owner's equal's too. */
function keptAtAnyLevel(entry: GroupPolicyEntry): GroupPolicyEntry {
  return { ...(entry.budget ? { budget: entry.budget } : {}), ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.strictDelivery === true ? { strictDelivery: true } : {}), ...(entry.grants ? { grants: entry.grants } : {}) };
}

/** The settings of `s` that its preset does not give, in the order a save writes them. */
function settingsBeyond(s: PolicySettings, base: PresetSettings): GroupPolicyEntry {
  const out: GroupPolicyEntry = {};
  const files = Object.fromEntries((["read", "write", "deny"] as const).flatMap((list) => (s.files[list].length ? [[list, s.files[list]]] : [])));
  if (Object.keys(files).length) out.files = files;
  if (s.shell !== base.shell) out.shell = s.shell;
  if (s.localhost !== base.localhost) out.localhost = s.localhost;
  if (s.apps !== base.apps) out.apps = s.apps;
  if (s.privateMemory !== base.privateMemory) out.privateMemory = s.privateMemory;
  if (s.outside !== base.outside) out.outside = s.outside;
  if (s.mcpServers !== "all" && s.mcpServers.length) out.mcpServers = s.mcpServers;
  if (s.subsessions !== base.subsessions) out.subsessions = s.subsessions;
  if (!sameNames(s.tomoToolsDeny, base.tomoToolsDeny)) out.tomoTools = { deny: s.tomoToolsDeny };
  if (s.fileWrite !== base.fileWrite) out.fileWrite = s.fileWrite;
  if (s.memory.visible !== "all" || !s.memory.core) {
    out.memory = { ...(s.memory.visible !== "all" ? { visible: s.memory.visible } : {}), ...(!s.memory.core ? { core: false } : {}) };
  }
  return out;
}

/** The same names, in any order. */
function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name) => b.includes(name));
}

/** A folder is not one: adding it is already a whole step of its own. */
export type PolicyOpening = { kind: "mac" | "me" | "memory" | "localhost" | "subsessions" } | { kind: "server"; name: string };

export function policyOpenings(from: GroupPolicyEntry, to: GroupPolicyEntry): PolicyOpening[] {
  // What an entry in conflict with itself gives is not settled: compare with a group that has nothing.
  const before = groupPolicyProblems(from).some((p) => p.settings.length === 2) ? {} : from;
  const [was, will] = [policyLevel(before), policyLevel(to)];
  const [a, b] = [policySettings(before), policySettings(to)];
  // On every level but the owner's, which has them already: no level gives them.
  const tasks = !a.subsessions && b.subsessions && will !== "me" ? [{ kind: "subsessions" as const }] : [];
  if (will !== "basic") return [...(POLICY_LEVELS.indexOf(will) > POLICY_LEVELS.indexOf(was) ? [{ kind: will }] : []), ...tasks];
  // Every other setting of the first level is less than a wider one.
  if (was !== "basic") return tasks;
  const had = a.mcpServers === "all" ? [] : a.mcpServers;
  return [
    ...(a.privateMemory === "blocked" && b.privateMemory !== "blocked" ? [{ kind: "memory" as const }] : []),
    ...(!a.localhost && b.localhost ? [{ kind: "localhost" as const }] : []),
    ...(b.mcpServers === "all" ? [] : [...new Set(b.mcpServers)].filter((name) => !had.includes(name)).map((name) => ({ kind: "server" as const, name }))),
    ...tasks,
  ];
}
