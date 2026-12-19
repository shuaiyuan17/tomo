/**
 * Known credential values taken out of a tool's output before the model or
 * OpenCode's database gets it: the rule the Claude path applies in its
 * PostToolUse hook (`credentialRedactionHooks`, agent/sdk-options.ts), on the
 * same redactor (credentials/redactor.ts).
 *
 * Literal values only, as there. While the redactor does not know every
 * stored value yet (a restart that has not read the keychain), nothing is
 * passed on: this rejects, and the plugin puts a fixed notice in the output's
 * place.
 */
import { waitForRedaction, scrubDeep } from "../../credentials/redactor.js";

/** What the model reads in place of an output that could not be checked. */
export const OUTPUT_WITHHELD = "[output withheld]";

/** `value` with every known credential value replaced; the same reference when it holds none. Rejects when the redactor is not ready in time. */
export type OutputRedactor = (value: unknown) => Promise<unknown>;

export const redactKnownCredentials: OutputRedactor = async (value) => {
  if (!(await waitForRedaction())) throw new Error("credential redaction is not ready");
  return scrubDeep(value);
};
