import type { RuntimeTool, RuntimeToolAnnotations, RuntimeToolArgs, RuntimeToolResult, RuntimeToolShape } from "../runtime/types.js";

/**
 * Define one of Tomo's own tools. The arguments are those of the Claude Agent
 * SDK's `tool()`, in the same order and with the same inference of the
 * handler's arguments from the schema, but the result is a `RuntimeTool`: a
 * plain record with no runtime behind it. `toClaudeMcpServer` turns a list of
 * them into what the SDK takes.
 *
 * An extra left out is left off the record (never an `undefined` key).
 */
export function defineTool<Shape extends RuntimeToolShape>(
  name: string,
  description: string,
  inputSchema: Shape,
  handler: (args: RuntimeToolArgs<Shape>, extra: unknown) => Promise<RuntimeToolResult>,
  extras?: { annotations?: RuntimeToolAnnotations; searchHint?: string; alwaysLoad?: boolean },
): RuntimeTool<Shape> {
  return {
    name,
    description,
    inputSchema,
    handler,
    ...(extras?.alwaysLoad !== undefined ? { alwaysLoad: extras.alwaysLoad } : {}),
    ...(extras?.searchHint !== undefined ? { searchHint: extras.searchHint } : {}),
    ...(extras?.annotations !== undefined ? { annotations: extras.annotations } : {}),
  };
}

/** A tool's text result, ok or failed. */
export type ToolText = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** A tool's answer as one text block; `isError` when the call failed. */
export function textResult(text: string, isError = false): ToolText {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}
