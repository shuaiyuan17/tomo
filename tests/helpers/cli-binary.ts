import { readFileSync } from "node:fs";
import { resolveClaudeExecutable } from "../../src/agent/claude-login.js";

/**
 * The names the bundled CLI reads from its environment, as far as its binary
 * shows them. The binary keeps most names in one table with nothing between
 * them (`…REMINDER_TURNSCLAUDE_CODE_SKILL…`), so a name counts as read when
 * some occurrence of it ends there: not followed by `_`, a digit or a lower
 * case letter, or followed by the start of the next name, and not after `_`.
 * A name that only ever appears inside a longer one (`X` in `X_TURNS`) is not
 * read.
 */
let binary: string | undefined;

function cliBinary(): string {
  // latin1: a byte per char, so the offsets are the file's and nothing is mangled.
  binary ??= readFileSync(resolveClaudeExecutable({}), "latin1");
  return binary;
}

const NEXT_NAME = /^(?:ANTHROPIC|CLAUDE|MCP|DISABLE|ENABLE|SLASH|SDK|SYSTEM|VOICE|LOCAL|AWS|GOOGLE|VERTEX|AZURE|OTEL|BASH|USE)_/;

export function cliReadsEnv(name: string): boolean {
  const bin = cliBinary();
  for (let at = bin.indexOf(name); at >= 0; at = bin.indexOf(name, at + 1)) {
    // After `_` it is the tail of a longer name (`CLAUDE_CODE_` + `MCP_TOOL_TIMEOUT`).
    if (at > 0 && bin[at - 1] === "_") continue;
    const after = bin.slice(at + name.length, at + name.length + 16);
    if (!/^[A-Z0-9_a-z]/.test(after) || NEXT_NAME.test(after)) return true;
  }
  return false;
}

const CREDENTIAL_NAME = /^(?:ANTHROPIC|CLAUDE)_(?:[A-Z0-9]+_)*?(?:API_KEY(?:_FD|_FILE_DESCRIPTOR)?|AUTH_TOKEN|OAUTH_TOKEN(?:_FD|_FILE_DESCRIPTOR)?|OAUTH_REFRESH_TOKEN|ACCESS_TOKEN|IDENTITY_TOKEN(?:_FILE)?|BASE_URL|PROJECT_ID|ORGANIZATION_ID|WORKSPACE_ID|FEDERATION_RULE_ID|ENVIRONMENT_KEY|PROFILE|CUSTOM_HEADERS)$|^CLAUDE_CODE_USE_[A-Z0-9_]+$/;

/** Where a name in the table starts after a letter or digit of the one before. */
const NAME_START = /(?<=[A-Z0-9])(?=(?:ANTHROPIC|CLAUDE|AWS|OTEL|SELF|MCP|CCR|DPKG|CLOUD|LOCAL|SDK|SLASH|SYSTEM|VOICE|DEBUG|ALLOW|DISABLE|ENABLE)_)/;

/**
 * The names in the binary that look like a credential, an account or an
 * inference provider: `ANTHROPIC_…` or `CLAUDE_…` ending in a key, a token,
 * a base URL, a workspace or project id or a profile, and `CLAUDE_CODE_USE_…`.
 * A heuristic: each run of upper-case text is split where a known prefix
 * follows a letter or digit (the table has no separators; after `_` the
 * prefix is part of the name, as in `CLAUDE_CODE_USE_ANTHROPIC_AWS`).
 */
export function cliCredentialEnvNames(): string[] {
  const seen = new Set<string>();
  for (const [run] of cliBinary().matchAll(/[A-Z][A-Z0-9_]{6,}/g)) {
    for (const name of run.split(NAME_START)) {
      // Longer than any real name: a run the split did not cut.
      if (name.length <= 48 && CREDENTIAL_NAME.test(name)) seen.add(name);
    }
  }
  return [...seen].sort();
}
