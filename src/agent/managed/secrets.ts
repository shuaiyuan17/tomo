/**
 * What may not leave this machine in a cloud task's brief, or in a message to
 * it later: a value the
 * credential broker holds (the redactor's list), or anything shaped like a
 * well-known secret. A literal check, for the accidental paste; it does not
 * judge whether a text is private (that is why, by convention, cloud tasks
 * run only when the owner asks for one).
 */
import { scrubKnownSecrets } from "../../credentials/redactor.js";

const PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "an Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { label: "a GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { label: "a Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { label: "an AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "a Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "an API secret key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { label: "a private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

/** What kind of secret the texts hold, or undefined when none is found. */
export function findSecret(texts: readonly string[]): string | undefined {
  for (const text of texts) {
    if (scrubKnownSecrets(text) !== text) return "a credential Tomo holds";
    for (const { label, re } of PATTERNS) if (re.test(text)) return label;
  }
  return undefined;
}
