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
import { ensureRedactionReady, redactionReady, scrubDeep } from "../../credentials/redactor.js";

/** What the model reads in place of an output that could not be checked. */
export const OUTPUT_WITHHELD = "[output withheld]";

/** How long one tool result waits for the redactor to load the stored values. The same cap as the Claude path's. */
export const REDACTION_READY_TIMEOUT_MS = 5_000;

/** `value` with every known credential value replaced; the same reference when it holds none. Rejects when the redactor is not ready in time. */
export type OutputRedactor = (value: unknown) => Promise<unknown>;

export const redactKnownCredentials: OutputRedactor = async (value) => {
  if (!(await readyWithin(REDACTION_READY_TIMEOUT_MS))) throw new Error("credential redaction is not ready");
  return scrubDeep(value);
};

async function readyWithin(ms: number): Promise<boolean> {
  if (redactionReady()) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ensureRedactionReady(),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
