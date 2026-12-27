import { readFileSync } from "node:fs";

/**
 * What the CLI probes were last run and reviewed against
 * (tests/fixtures/cli-contract.json, docs/cli-contract.md): the pinned SDK and
 * the CLI it ships, the lists a probe compares the CLI with, and the fixed
 * lines the CLI writes that Tomo's code or fakes reproduce.
 */
export interface CliContract {
  sdk: string;
  cli: string;
  sessionRecordKinds: string[];
  /** Built-in tools (no `mcp__`) on the init frame of a session built by sdkOptions. */
  tools: { owner: string[]; group: string[] };
  /** Credential and provider env names the CLI's binary holds (tests/helpers/cli-binary.ts). */
  credentialEnv: string[];
  prose: { interruptedToolResult: string; noResponseRequested: string; interruptedByUser: string; interruptedForToolUse: string };
}

export const CLI_CONTRACT = JSON.parse(readFileSync(new URL("../fixtures/cli-contract.json", import.meta.url), "utf-8")) as CliContract;

/** What `seen` has that `recorded` does not, and the other way round. */
export function contractDiff(seen: readonly string[], recorded: readonly string[]): { added: string[]; gone: string[] } {
  return { added: seen.filter((item) => !recorded.includes(item)), gone: recorded.filter((item) => !seen.includes(item)) };
}
