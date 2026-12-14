/**
 * SPIKE: `AgentRuntime` on OpenCode V2, embedded (`@opencode/sdk`, in-process).
 *
 * How it maps:
 * - The runtime is a library in this process: no server, no port. Sessions
 *   live in one SQLite file (`stateDir/sessions.db`); a session is resumed by
 *   its id against that file.
 * - Host tools are registered by a plugin object, so their handlers are the
 *   daemon's own closures (what `createSdkMcpServer` gives on Claude).
 * - `tool.execute.before` is the PreToolUse analogue: the host can refuse a
 *   call or rewrite its input before it runs.
 * - Every tool of OpenCode's own is denied by config, so only host tools exist.
 * - The per-turn system prompt is added by the `context` session hook.
 *
 * Needs Node 24+ (the packages use `await using`); the daemon supports 22.
 * `@opencode/sdk` is imported lazily so that nothing else pays for that.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeTool,
  ToolGateDecision,
  ToolGateRequest,
  TurnInput,
  TurnUsage,
} from "./agent-runtime.js";

export interface OpencodeRuntimeOptions {
  /** Where the runtime keeps what it owns (sessions.db, its config directory). */
  stateDir: string;
  /** The directory sessions run in (OpenCode's "location"). */
  workspaceDir: string;
  /** Default `provider/model`. */
  model: string;
  /** OpenCode's `providers` config block, e.g. `{ ollama: { settings: { baseURL } } }`. */
  providers?: Record<string, unknown>;
  /** The agent's base system prompt (replaces OpenCode's coding-agent prompt). */
  basePrompt: string;
  /** Host tools, exposed to the model as `<namespace>_<name>`. */
  tools?: { namespace: string; description: string; definitions: RuntimeTool[] };
  /** Asked before every tool call. Absent: every call is allowed. */
  gate?: (request: ToolGateRequest) => Promise<ToolGateDecision> | ToolGateDecision;
  /** Every raw runtime event, for finding out what it really sends. */
  onRawEvent?: (event: RawEvent) => void;
  onLog?: (line: string) => void;
  /** How long to wait for the model catalog to list `model`. */
  catalogTimeoutMs?: number;
}

export interface RawEvent {
  type: string;
  [key: string]: unknown;
}

/** The slice of the embedded host this adapter calls. The generated client is far larger and still moving. */
interface Host {
  sessions: {
    create(input: Record<string, unknown>): Promise<{ id: string }>;
    get(input: { sessionID: string }): Promise<{ id: string }>;
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
    interrupt(input: { sessionID: string }): Promise<unknown>;
  };
  events: { subscribe(input?: Record<string, unknown>, options?: { signal?: AbortSignal }): AsyncIterable<RawEvent> };
  model: { list(input: Record<string, unknown>): Promise<{ data: Array<{ id: string; providerID: string }> }> };
  close(): Promise<void>;
}

const AGENT = "tomo";

export class OpencodeRuntime implements AgentRuntime {
  readonly name = "opencode";
  private host: Host | undefined;
  /** The system prompt of the turn each session is running, read by the `context` hook. */
  private readonly turnPrompts = new Map<string, string>();

  constructor(private readonly options: OpencodeRuntimeOptions) {}

  async start(): Promise<void> {
    const { stateDir, workspaceDir, tools } = this.options;
    const configDir = join(stateDir, "config");
    for (const dir of [stateDir, configDir, workspaceDir]) mkdirSync(dir, { recursive: true });

    const { OpenCode } = await import("@opencode/sdk");
    const { Plugin } = await import("@opencode/plugin");

    const toolAction = tools ? `${tools.namespace.replaceAll(".", "_")}_*` : undefined;
    // Last match wins: nothing of OpenCode's own, then the host's tools.
    const permissions = [
      { action: "*", resource: "*", effect: "deny" },
      ...(toolAction ? [{ action: toolAction, resource: "*", effect: "allow" }] : []),
    ];
    const config = {
      model: this.options.model,
      default_agent: AGENT,
      update: "disable",
      share: "disabled",
      permissions,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      agents: {
        [AGENT]: { mode: "primary", description: "Tomo (spike)", system: this.options.basePrompt, permissions },
      },
    };

    const plugin = Plugin.define({
      id: "tomo-host",
      setup: async (ctx) => {
        if (tools) {
          await ctx.tool.transform((editor) => {
            editor.namespace({ name: tools.namespace, description: tools.description });
            for (const def of tools.definitions) {
              const schema = z.object(def.inputSchema as z.ZodRawShape);
              editor.add({
                name: def.name,
                description: def.description,
                input: z.toJSONSchema(schema) as never,
                // Listed to the model as a tool of its own, not behind Code Mode's `execute`.
                options: { namespace: tools.namespace, codemode: false } as never,
                execute: (async (input: unknown) => {
                  // The model's arguments are checked here, as the Claude SDK does before a handler runs.
                  const parsed = schema.safeParse(input);
                  if (!parsed.success) throw new Error(`invalid arguments: ${z.prettifyError(parsed.error)}`);
                  const result = await def.handler(parsed.data as never, undefined);
                  const text = result.content.map((block) => block.text ?? "").join("\n");
                  if (result.isError) throw new Error(text);
                  return { content: text };
                }) as never,
              });
            }
          });
        }
        await ctx.tool.hook("execute.before", async (event) => {
          if (!this.options.gate) return;
          const decision = await this.options.gate({
            sessionId: event.sessionID,
            tool: event.tool,
            input: event.input,
            callId: event.id,
          });
          if (!decision.allow) throw new Error(decision.reason);
          if (decision.input !== undefined) event.input = decision.input;
        });
        await ctx.session.hook("context", (event) => {
          const extra = this.turnPrompts.get(event.sessionID);
          if (extra) (event.system as Array<{ type: "text"; text: string }>).push({ type: "text", text: extra });
        });
      },
    });

    this.host = (await OpenCode.create({
      database: { path: join(stateDir, "sessions.db") },
      config: { directory: configDir, project: false, claude: false, content: JSON.stringify(config) },
      instructions: { claude: false },
      fs: { filewatcher: false },
      plugins: [plugin],
      log: { level: "warn", emit: (entry: { message: unknown }) => this.options.onLog?.(`${entry.message}`) },
    })) as unknown as Host;

    await this.waitForModel(this.options.model);
  }

  async *runTurn(input: TurnInput): AsyncGenerator<RuntimeEvent, void, void> {
    const host = this.requireHost();
    const model = splitModel(input.model ?? this.options.model);

    let sessionId = input.sessionId;
    if (sessionId) {
      // Fail here, not as a silent new conversation, when this database does not know the id.
      await host.sessions.get({ sessionID: sessionId });
    } else {
      const created = await host.sessions.create({
        location: { directory: this.options.workspaceDir },
        title: "tomo spike",
        agent: AGENT,
        model: { providerID: model.providerID, id: model.modelID },
      });
      sessionId = created.id;
    }
    yield { type: "session", sessionId, resumed: input.sessionId !== undefined };

    if (input.systemPrompt) this.turnPrompts.set(sessionId, input.systemPrompt);
    const abort = new AbortController();
    const onAbort = (): void => {
      void this.interrupt(sessionId);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const texts: string[] = [];
    let current = "";
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const toolNames = new Map<string, string>();
    let prompted = false;

    try {
      for await (const event of host.events.subscribe(undefined, { signal: abort.signal })) {
        this.options.onRawEvent?.(event);

        if (event.type === "server.connected" && !prompted) {
          // Only now is nothing of this turn lost: the stream is attached (it has no replay).
          prompted = true;
          await host.sessions.prompt({ sessionID: sessionId, text: input.text });
          continue;
        }

        const data = (event.data ?? event.properties ?? event) as Record<string, unknown>;
        if (data.sessionID !== sessionId) continue;

        switch (event.type) {
          case "session.text.started":
            current = "";
            break;
          case "session.text.delta":
            current += String(data.delta ?? "");
            yield { type: "text-delta", text: String(data.delta ?? "") };
            break;
          case "session.text.ended": {
            const text = typeof data.text === "string" ? data.text : current;
            current = "";
            if (text.trim()) {
              texts.push(text);
              yield { type: "text", text };
            }
            break;
          }
          case "session.tool.input.started":
            // The only event that names the tool; the later ones carry the call id alone.
            toolNames.set(String(data.id), String(data.name ?? ""));
            break;
          case "session.tool.called": {
            const callId = String(data.id);
            yield { type: "tool-call", callId, tool: toolNames.get(callId) ?? "", input: data.input };
            break;
          }
          case "session.tool.success":
          case "session.tool.failed": {
            const callId = String(data.id);
            const failed = event.type === "session.tool.failed";
            yield {
              type: "tool-result",
              callId,
              tool: toolNames.get(callId) ?? "",
              output: failed ? describe(data.error) : describe(data.content),
              isError: failed,
            };
            break;
          }
          case "session.step.ended": {
            const tokens = (data.tokens ?? {}) as { input?: number; output?: number; cache?: { read?: number; write?: number } };
            usage.inputTokens += tokens.input ?? 0;
            usage.outputTokens += tokens.output ?? 0;
            usage.cacheReadTokens += tokens.cache?.read ?? 0;
            usage.cacheWriteTokens += tokens.cache?.write ?? 0;
            usage.costUsd += typeof data.cost === "number" ? data.cost : 0;
            break;
          }
          case "session.execution.succeeded":
            yield { type: "result", sessionId, text: texts.join("\n\n"), usage, model: `${model.providerID}/${model.modelID}` };
            return;
          case "session.execution.failed":
            yield { type: "error", sessionId, message: describe(data.error ?? data.message ?? data) };
            return;
          case "session.execution.interrupted":
            yield { type: "error", sessionId, message: `interrupted (${describe(data.reason)})` };
            return;
          default:
            break;
        }
      }
      yield { type: "error", sessionId, message: "the event stream ended before the turn did" };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      this.turnPrompts.delete(sessionId);
      abort.abort();
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.requireHost().sessions.interrupt({ sessionID: sessionId });
  }

  async close(): Promise<void> {
    const host = this.host;
    this.host = undefined;
    await host?.close();
  }

  /** The catalog (models.dev) loads after the host is up; a prompt before that has no model to run on. */
  private async waitForModel(model: string): Promise<void> {
    const host = this.requireHost();
    const want = splitModel(model);
    const deadline = Date.now() + (this.options.catalogTimeoutMs ?? 30_000);
    for (;;) {
      const listed = await host.model.list({ location: { directory: this.options.workspaceDir } });
      if (listed.data.some((m) => m.providerID === want.providerID && m.id === want.modelID)) return;
      if (Date.now() > deadline) throw new Error(`model ${model} is not in the catalog (${listed.data.length} models listed)`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private requireHost(): Host {
    if (!this.host) throw new Error("OpencodeRuntime is not started");
    return this.host;
  }
}

function splitModel(model: string): { providerID: string; modelID: string } {
  const slash = model.indexOf("/");
  if (slash <= 0) throw new Error(`expected provider/model, got "${model}"`);
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((block) => (typeof block?.text === "string" ? block.text : JSON.stringify(block))).join("\n");
  if (value === undefined || value === null) return "";
  if (value instanceof Error) return value.message;
  if (typeof value === "object" && typeof (value as { message?: unknown }).message === "string") return (value as { message: string }).message;
  return JSON.stringify(value);
}
