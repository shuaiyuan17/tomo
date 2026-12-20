/**
 * Known credential values out of a tool's output, as the Claude path's
 * PostToolUse hook does, on the same redactor. While the redactor does not
 * know every stored value yet this rejects, and the plugin puts a fixed
 * notice in the output's place.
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
