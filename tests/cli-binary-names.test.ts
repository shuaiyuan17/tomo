import { describe, expect, it } from "vitest";
import { credentialEnvNamesIn, credentialInventory, occursIn, readsEnvIn } from "./helpers/cli-binary.js";

// Where a name ends in the CLI's binary, on the shapes it takes there: names
// glued to the next one, to a camelCase word, to a message, to lower case.
// The inventory in tests/cli-probe-env.test.ts rests on this guess.

describe("cutting env names out of the CLI's binary", () => {
  it("finds a credential name wherever it ends", () => {
    const text = [
      "x_REMINDER_TURNSCLAUDE_CODE_MEMORY_API_TOKENArgument_of", // an upper-case word going on in lower case
      " CLAUDE_CODE_SLACK_TAG_TOKENCode Mode",
      " CLAUDE_CODE_MCP_SERVE_AUTH_TOKENNODE_TLS_REJECT_UNAUTHORIZED", // the next name in the table
      " ANTHROPIC_ENVIRONMENT_IDANTHROPIC_SESSION_IDhandleItem", // two names, then a lower-case letter
      " CLAUDE_CODE_CCR_WORKER_SOCKETtrue",
      " CLAUDE_CODE_RUNNER_MODEL_SOCKETCLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
      " a custom ANTHROPIC_BASE_URLthis tool", // a capital before lower case that ends the name
      " (_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL does not apply)", // a `_`-led name in a message
      " CCR_OAUTH_TOKEN_FILE SELF_HOSTED_RUNNER_POOL_SECRET",
      " CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH", // a family word inside a name, after `_`, does not start one
      " CLAUDE_CODE_SESSION_IDENTITY_TOKEN", // not CLAUDE_CODE_SESSION_ID
    ].join("");
    expect(credentialEnvNamesIn(text)).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_ENVIRONMENT_ID",
      "ANTHROPIC_SESSION_ID",
      "CCR_OAUTH_TOKEN_FILE",
      "CLAUDE_CODE_CCR_WORKER_SOCKET",
      "CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN",
      "CLAUDE_CODE_MEMORY_API_TOKEN",
      "CLAUDE_CODE_RUNNER_MODEL_SOCKET",
      "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
      "CLAUDE_CODE_SESSION_IDENTITY_TOKEN",
      "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
      "CLAUDE_CODE_SLACK_TAG_TOKEN",
      "SELF_HOSTED_RUNNER_POOL_SECRET",
      "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    ]);
  });

  it("finds no name that is not a credential's, nor the tail of a longer name", () => {
    expect(credentialEnvNamesIn("CLAUDE_CODE_MAX_OUTPUT_TOKENS CLAUDE_CODE_DISABLE_TERMINAL_TITLE MY_CLAUDE_CODE_OAUTH_TOKEN x_ANTHROPIC_API_KEY")).toEqual([]);
  });

  it("misses a name glued to an upper-case word it does not know as a name's first: the one known gap", () => {
    expect(credentialEnvNamesIn(" CLAUDE_CODE_OAUTH_TOKENFOO_BAR ")).toEqual([]);
    expect(credentialEnvNamesIn(" CLAUDE_CODE_OAUTH_TOKENGIT_DIR ")).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("says a name is read where it ends, and not where it is only part of a longer one", () => {
    expect(readsEnvIn("CLAUDE_CODE_MEMORY_API_TOKENArgument", "CLAUDE_CODE_MEMORY_API_TOKEN")).toBe(true);
    expect(readsEnvIn("ANTHROPIC_SESSION_IDhandleItem", "ANTHROPIC_SESSION_ID")).toBe(true);
    expect(readsEnvIn("X_TOKENNODE_OPTIONS", "X_TOKEN")).toBe(true);
    expect(readsEnvIn("CLAUDE_CODE_X_TURNSCLAUDE_CODE_Y", "CLAUDE_CODE_X")).toBe(false);
    expect(readsEnvIn("A_CLAUDE_CODE_X ", "CLAUDE_CODE_X")).toBe(false);
  });

  it("judges the recorded list the same in every platform's build: a name the scan misses here is gone only when it is not there at all", () => {
    // Where the name sits decides whether the scan cuts it out: here it is glued to a word it does not know.
    const linux = "x CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_MEMORY_API_TOKENSQLITE_OPEN_SHAREDCACHE";
    expect(credentialEnvNamesIn(linux)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(credentialInventory(linux, ["CLAUDE_CODE_MEMORY_API_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])).toEqual({ seen: ["CLAUDE_CODE_OAUTH_TOKEN"], added: [], gone: [] });
    // A new name the scan finds is added, whatever is recorded; a recorded name with no trace left is gone.
    expect(credentialInventory(linux, ["CLAUDE_CODE_MEMORY_API_TOKEN", "CLAUDE_CODE_SLACK_TAG_TOKEN"])).toEqual({
      seen: ["CLAUDE_CODE_OAUTH_TOKEN"], added: ["CLAUDE_CODE_OAUTH_TOKEN"], gone: ["CLAUDE_CODE_SLACK_TAG_TOKEN"],
    });
    expect(occursIn("A_CLAUDE_CODE_X ", "CLAUDE_CODE_X")).toBe(false);
    expect(occursIn("TF_BUILDCLAUDE_CODE_XSQLITE_Y", "CLAUDE_CODE_X")).toBe(true);
  });
});
