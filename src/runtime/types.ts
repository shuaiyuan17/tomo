/**
 * What Tomo asks of an agent runtime, in its own shapes and with no runtime
 * SDK import; each adapter converts at its edge (Claude: `mcp/claude-server.ts`).
 */
import type { z } from "zod";

/** A tool's arguments as a zod raw shape: one zod type per argument name. */
export type RuntimeToolShape = z.ZodRawShape;

/** Each field's parsed (output) type, so a defaulted argument is always present; `unknown` for the wide shape. */
export type RuntimeToolArgs<Shape extends RuntimeToolShape> = {
  [K in keyof Shape]: Shape[K] extends { _output: infer O } ? O : unknown;
} & {};

/** One block of a tool result. The two kinds Tomo's tools return. */
export type RuntimeToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** MCP's `CallToolResult`, cut down; a type alias so it stays assignable to the open MCP type. */
export type RuntimeToolResult = {
  content: RuntimeToolContent[];
  /** The call failed; the content says why. */
  isError?: boolean;
};

/**
 * The `extra` of a call from a runtime that starts no subagents (OpenCode): the
 * session's own thread made it. Compared by identity; any other `extra`
 * without a call id is not known to be the thread's own.
 */
export const OWN_THREAD_CALL: object = Object.freeze({ ownThread: true });

/** Hints about a tool's effects, as MCP's `ToolAnnotations` names them. */
export type RuntimeToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * One tool Tomo offers the model, built with `defineTool`. `handler` is a
 * method so its arguments compare bivariantly: as a function property no tool
 * would fit a list. A runtime parses arguments with `inputSchema` first.
 */
export type RuntimeTool<Shape extends RuntimeToolShape = RuntimeToolShape> = {
  name: string;
  description: string;
  inputSchema: Shape;
  /** `extra` is the runtime's own per-call context; Tomo's handlers do not read it. */
  handler(args: RuntimeToolArgs<Shape>, extra: unknown): Promise<RuntimeToolResult>;
  /** Shown to the model with the prompt, never deferred behind tool search. */
  alwaysLoad?: boolean;
  /** Words a deferred tool is found by in tool search. */
  searchHint?: string;
  annotations?: RuntimeToolAnnotations;
};
