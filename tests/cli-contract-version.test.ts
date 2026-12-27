import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// The probes (tests/cli-probe-*.test.ts) and the fixtures they compare with
// were recorded on one SDK and the CLI it ships. A bump must be looked at with
// them, not only pass them: a probe asserts what Tomo relies on, and cannot
// see a new behaviour nobody asked it about.

// The package's exports do not include its package.json: read it beside its entry point.
const sdkDir = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
const sdk = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf-8")) as { version: string; claudeCodeVersion?: string };

const WHAT_TO_DO = [
  "The installed Agent SDK or its bundled CLI is not the one the CLI probes were recorded on. Before changing tests/fixtures/cli-contract.json:",
  "1. run `npx vitest run tests/cli-probe-*.test.ts tests/cli-fake-parity.test.ts tests/cli-prose-corpus.test.ts` and read every failure as a change in what Tomo relies on;",
  "2. go through the inventory in docs/cli-contract.md: a row marked 'not probed' is checked by hand, and the manual probes listed there are run;",
  "3. for a failure, fix Tomo (or the fake, saying so in the parity table), never only the expectation;",
  "4. then set sdk and cli in tests/fixtures/cli-contract.json to the versions below, and the 'Recorded on' line in docs/cli-contract.md.",
].join("\n");

describe("the CLI the probes were recorded on", () => {
  it("is the one installed", () => {
    expect({ sdk: sdk.version, cli: sdk.claudeCodeVersion }, WHAT_TO_DO).toEqual({ sdk: CLI_CONTRACT.sdk, cli: CLI_CONTRACT.cli });
  });

  it("docs/cli-contract.md names the same versions", () => {
    const doc = readFileSync(new URL("../docs/cli-contract.md", import.meta.url), "utf-8");
    expect(doc).toContain(`Recorded on: Agent SDK ${CLI_CONTRACT.sdk}, Claude CLI ${CLI_CONTRACT.cli}.`);
  });
});
