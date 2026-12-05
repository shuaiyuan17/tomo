/**
 * The task_* tools of a cloud-hosted task, as Managed Agents custom tools.
 * They are the very tool objects a local task gets (buildTaskSelfTools),
 * so both run the same handlers against the same SubsessionService: a
 * custom tool call that arrives on the event stream is validated against
 * the tool's own zod schema and handed to its handler, here, in this
 * process. The cloud side only ever sees the name, description and schema.
 */
import { z } from "zod";
import type { BetaManagedAgentsCustomToolParams } from "@anthropic-ai/sdk/resources/beta/agents/agents";
import { errorMessage } from "../../error-text.js";

/** What a task tool object exposes (the Agent SDK's SdkMcpToolDefinition, loosely typed). */
export interface TaskToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  handler: (args: never, extra: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
}

export interface ToolResultText {
  text: string;
  isError?: boolean;
}

/** One custom tool declaration per task tool, in the order given (a stable order keeps the agent's version stable). */
export function customToolsFrom(tools: readonly TaskToolDefinition[]): BetaManagedAgentsCustomToolParams[] {
  return tools.map((t) => {
    const schema = z.toJSONSchema(z.object(t.inputSchema), { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    return {
      type: "custom" as const,
      name: t.name,
      description: t.description,
      input_schema: { ...schema, type: "object" as const },
    };
  });
}

/**
 * Run one custom tool call: find the tool, validate the input with its zod
 * shape, call its handler. Never throws: an unknown tool, bad input or a
 * handler that throws comes back as an error result the agent can read.
 */
export async function runTaskTool(tools: readonly TaskToolDefinition[], name: string, input: unknown): Promise<ToolResultText> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { text: `Unknown tool ${name}. The tools you have here: ${tools.map((t) => t.name).join(", ")}.`, isError: true };
  const parsed = z.object(tool.inputSchema).safeParse(input ?? {});
  if (!parsed.success) {
    return { text: `${name} failed: the input does not match its schema (${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}). Nothing was done.`, isError: true };
  }
  try {
    const result = await tool.handler(parsed.data as never, {});
    const text = result.content.map((c) => (c.type === "text" ? c.text ?? "" : "")).filter(Boolean).join("\n");
    return { text: text || (result.isError ? `${name} failed.` : "Done."), ...(result.isError ? { isError: true } : {}) };
  } catch (err) {
    return { text: `${name} failed: ${errorMessage(err)}`, isError: true };
  }
}
