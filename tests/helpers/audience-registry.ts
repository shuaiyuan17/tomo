import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// The registries the audience matrix's meta tests hold the rows to, read from
// the source where the code has no runtime list: the tools `defineTool` makes,
// the `TomoEventType` union, the `SessionKind` union, the `Channel` interface's
// methods, and every module outside src/channels/ that calls a channel's
// outbound method. Each is a scan, so each says what it would miss.

export const SRC = join(import.meta.dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const read = (path: string) => readFileSync(path, "utf8");

/** The members of `export type <name> = | "a" | "b" ...;` in `file` (comments between members allowed). */
export function stringUnion(file: string, name: string): string[] {
  const text = read(join(SRC, file));
  const start = text.indexOf(`export type ${name} =`);
  if (start < 0) throw new Error(`no union ${name} in ${file}`);
  const uncommented = text.slice(start).replace(/\/\/.*$/gm, "");
  const body = uncommented.slice(0, uncommented.indexOf(";"));
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

/**
 * The name of every tool a `defineTool(` call in src/ makes: its first
 * argument, a string literal or a constant holding one (`const X = "…"`
 * anywhere in src/). Misses a name built at run time: such a call site is
 * returned in `unresolved` (file:line), which the meta test holds to a list.
 */
export function definedToolNames(root = SRC): { names: string[]; unresolved: string[] } {
  const files = sourceFiles(root);
  const constants = new Map<string, string>();
  for (const file of files) for (const m of read(file).matchAll(/\bconst ([A-Z][A-Z0-9_]*)\s*=\s*"([a-z_]+)"/g)) constants.set(m[1]!, m[2]!);
  const names: string[] = [];
  const unresolved: string[] = [];
  for (const file of files) {
    const text = read(file);
    for (const m of text.matchAll(/\bdefineTool\(\s*(?:"([a-z_]+)"|([A-Za-z_][A-Za-z0-9_]*))/g)) {
      if (file.endsWith(join("mcp", "define-tool.ts"))) continue;
      const literal = m[1] ?? (m[2] ? constants.get(m[2]) : undefined);
      if (literal) names.push(literal);
      else unresolved.push(`${relative(root, file)}:${text.slice(0, m.index).split("\n").length}`);
    }
  }
  return { names: [...new Set(names)].sort(), unresolved };
}

/** The methods of `export interface Channel {` in src/channels/types.ts. */
export function channelMethods(): string[] {
  const text = read(join(SRC, "channels", "types.ts"));
  const start = text.indexOf("export interface Channel {");
  const end = text.indexOf("\n}", start);
  return [...text.slice(start, end).matchAll(/^\s{2}([a-zA-Z]+)\??\(/gm)].map((m) => m[1]!);
}

/** The `Channel` methods that put something in front of people. */
export const CHANNEL_OUTBOUND = ["send", "sendGroup", "sendVoice", "setChatTitle", "reactToMessage", "editMessage", "unsendMessage", "retractBlock"] as const;

/**
 * Modules outside src/channels/ that call one of {@link CHANNEL_OUTBOUND} on a
 * channel: `<receiver>.<method>(` where the receiver names a channel (a word
 * ending in `channel`/`Channel`, or `chat`, `dm`). Misses a channel held under
 * another name: the doc says so.
 */
export function channelOutletModules(root = SRC): Map<string, number> {
  const out = new Map<string, number>();
  const re = new RegExp(`\\b(?:[A-Za-z_.]*[cC]hannel|chat|dm)\\.(?:${CHANNEL_OUTBOUND.join("|")})\\(`, "g");
  for (const file of sourceFiles(root)) {
    if (file.startsWith(join(root, "channels") + "/")) continue;
    const count = [...read(file).matchAll(re)].length;
    if (count > 0) out.set(relative(root, file), count);
  }
  return out;
}
