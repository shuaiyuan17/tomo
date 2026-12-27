import { readFileSync } from "node:fs";

/**
 * Real lines the Claude CLI wrote, one per line, in tests/fixtures/cli-prose/
 * (docs/cli-contract.md, "Text Tomo parses"): captured by the probes on the
 * pinned CLI, or quoted from a fix that met them. What varies from run to run
 * is written as a placeholder (`corpusLine`).
 */
export function readCorpus(name: string): string[] {
  return readFileSync(new URL(`../fixtures/cli-prose/${name}.txt`, import.meta.url), "utf-8").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
}

/** A line as the corpus keeps it: the stand-in's port and a reset's clock time are placeholders. */
export function corpusLine(text: string): string {
  return text.trim()
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    // The conversation's size counts the system prompt, which names the checkout's paths.
    .replace(/only ~\d+ tokens/g, "only ~<n> tokens")
    .replace(/resets \d{1,2}(?::\d{2})?[ap]m \([A-Za-z_]+\/[A-Za-z_]+\)/g, "resets <time> (<zone>)");
}

/** A corpus line made concrete for a parser: placeholders filled with plausible values. */
export function concreteLine(line: string): string {
  return line.replace("127.0.0.1:<port>", "127.0.0.1:61234").replace("only ~<n> tokens", "only ~2837 tokens").replace("resets <time> (<zone>)", "resets 7:30pm (Asia/Tokyo)");
}
