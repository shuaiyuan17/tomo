/**
 * What Tomo asks of an agent runtime, in shapes of its own: no import of a
 * runtime's SDK here, so the modules that only describe Tomo (its tools today,
 * its session interface later) do not depend on which runtime runs them. A
 * runtime's adapter converts at its edge (for Claude: `mcp/claude-server.ts`).
 */
import type { z } from "zod";

/** A tool's arguments as a zod raw shape: one zod type per argument name. */
export type RuntimeToolShape = z.ZodRawShape;

/**
 * The arguments a handler receives: each field's parsed (output) type, so a
 * defaulted argument is always present.
 */
export type RuntimeToolArgs<Shape extends RuntimeToolShape> = {
  [K in keyof Shape]: Shape[K] extends { _output: infer O } ? O : never;
} & {};

/** One block of a tool result. The two kinds Tomo's tools return. */
export type RuntimeToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/**
 * What a handler resolves to: the MCP `CallToolResult` shape, cut down to what
 * Tomo's tools use. A type alias, not an interface, so it stays assignable to
 * the MCP type (which is open to further keys).
 */
export type RuntimeToolResult = {
  content: RuntimeToolContent[];
  /** The call failed; the content says why. */
  isError?: boolean;
};

/** Hints about a tool's effects, as MCP's `ToolAnnotations` names them. */
export type RuntimeToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/**
 * One tool Tomo offers the model. Built with `defineTool` (`mcp/define-tool.ts`).
 * The default `any` is what lets tools of different shapes share a list
 * (`RuntimeTool[]`): a handler is contravariant in its arguments.
 */
export type RuntimeTool<Shape extends RuntimeToolShape = any> = {
  name: string;
  description: string;
  inputSchema: Shape;
  /** `extra` is the runtime's own per-call context; Tomo's handlers do not read it. */
  handler: (args: RuntimeToolArgs<Shape>, extra: unknown) => Promise<RuntimeToolResult>;
  /** Shown to the model with the prompt, never deferred behind tool search. */
  alwaysLoad?: boolean;
  /** Words a deferred tool is found by in tool search. */
  searchHint?: string;
  annotations?: RuntimeToolAnnotations;
};
