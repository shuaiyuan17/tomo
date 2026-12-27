import { vi } from "vitest";
import { CLI_CREDENTIAL_ENV } from "../../src/agent/cli-credential-env.js";

/** A `pass` name stubbed beside the others: inert for a test's stand-in CLI, unlike a proxy or a CA file. */
export const PASSED_PROBE = "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE";

const inScope = (scope: string) => Object.keys(CLI_CREDENTIAL_ENV).filter((name) => CLI_CREDENTIAL_ENV[name]![0] === scope);

/**
 * Every `every` and `profile` name of CLI_CREDENTIAL_ENV, and PASSED_PROBE,
 * set in this process's env (`vi.stubEnv`: undo with `vi.unstubAllEnvs`) to a
 * marked fake. Returns the names by scope.
 */
export function stubCredentialEnv(): { every: string[]; profile: string[] } {
  const every = inScope("every");
  const profile = inScope("profile");
  for (const name of [...every, ...profile, PASSED_PROBE]) vi.stubEnv(name, `probe-fake-${name}`);
  return { every, profile };
}

/** Which of `names` `env` holds. */
export function held(env: NodeJS.ProcessEnv | Record<string, unknown>, names: readonly string[]): string[] {
  return names.filter((name) => env[name] !== undefined);
}
