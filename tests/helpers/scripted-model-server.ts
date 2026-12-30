// A model server that says what a test tells it to: enough of Ollama's API
// (`/api/tags`, `/api/show`) for OpenCode to list one model, and an
// OpenAI-style streaming `/v1/chat/completions` that answers each request
// with the next scripted reply. It lets the contract test drive real tool
// calls through the real OpenCode with no model, the same on every run.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type ScriptedReply =
  | { text: string; reasoning?: string }
  /** Tool calls, after `text` when given: one model call that says something and then calls. With `cut`, the connection drops once the calls are written, before the stream's end. */
  | { calls: Array<{ name: string; input: unknown }>; text?: string; cut?: true }
  /** Say `partial`, then drop the connection in the middle of the stream. */
  | { drop: string; reasoning?: string };

export interface ChatRequest {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string; description: string; parameters: { type?: string; properties: Record<string, unknown>; required?: string[] } } }>;
}

export const SCRIPTED_MODEL = "scripted:latest";
/** A second name for the same script. OpenCode gives a model whose id has "gpt-" in it (4 aside) `patch` in place of `edit` and `write`. */
export const SCRIPTED_PATCH_MODEL = "gpt-5-scripted:latest";

export interface ScriptedServerOptions {
  /** The window `/api/show` reports. 32,768 unless given. */
  contextLength?: number;
  /** "estimate": each call reports its prompt as chars/4 of what it was sent, as a real provider measures it. Otherwise 10 prompt tokens. */
  usage?: "estimate";
  /** `/api/show` says the model takes pictures. Otherwise OpenCode sends it none. */
  vision?: true;
}

/** A request's size as the server measures it: chars/4 of its messages and tools. */
const requestTokens = (request: { messages: unknown; tools?: unknown }): number => Math.ceil((JSON.stringify(request.messages) + JSON.stringify(request.tools ?? [])).length / 4);

export class ScriptedModelServer {
  /** Every chat request received, in order (the refused ones too). */
  readonly requests: ChatRequest[] = [];
  /** When set, a request over this many tokens (`requestTokens`) is refused as OpenAI refuses one past the window, and takes nothing from the script. */
  overflowAt: number | undefined;
  /** Pictures (base64) the server refuses, as a provider that cannot decode one does: any request holding one gets a 400 and takes nothing from the script. */
  readonly refusedPictures = new Set<string>();
  constructor(private readonly options: ScriptedServerOptions = {}) {}
  private readonly script: ScriptedReply[] = [];
  private server: Server | undefined;
  private nextCall = 1;

  /** Queue the replies of the next model calls. A request with nothing queued gets the text "(nothing scripted)". */
  reply(...replies: ScriptedReply[]): void {
    this.script.push(...replies);
  }

  /** How many queued replies no request has taken yet. */
  get queued(): number {
    return this.script.length;
  }

  /** Drop the replies no request has taken; how many there were. */
  clearScript(): number {
    return this.script.splice(0).length;
  }

  /** The system messages of request `index`, and the names of the tools it offered. */
  offered(index: number): { system: string[]; tools: string[] } {
    const request = this.requests[index]!;
    return {
      system: request.messages.filter((message) => message.role === "system").map((message) => String(message.content)),
      tools: (request.tools ?? []).map((tool) => tool.function.name).sort(),
    };
  }

  /** The tool results the model was sent in request `index`, as text. */
  toolResults(index: number): string[] {
    return this.requests[index]!.messages.filter((message) => message.role === "tool").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        const details = { parent_model: "", format: "gguf", family: "scripted", families: ["scripted"], parameter_size: "1B", quantization_level: "Q4" };
        if (req.url === "/api/tags") return json({ models: [SCRIPTED_MODEL, SCRIPTED_PATCH_MODEL].map((name) => ({ name, model: name, modified_at: "2026-01-01T00:00:00Z", size: 1, digest: "0".repeat(64), details })) });
        if (req.url === "/api/show") return json({ details, capabilities: ["completion", "tools", "thinking", ...(this.options.vision ? ["vision"] : [])], model_info: { "general.architecture": "scripted", "scripted.context_length": this.options.contextLength ?? 32_768 }, modified_at: "2026-01-01T00:00:00Z" });
        if (req.url !== "/v1/chat/completions") { res.writeHead(404); res.end(); return; }

        const request = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as ChatRequest;
        this.requests.push(request);
        const tokens = requestTokens(request);
        if (this.overflowAt !== undefined && tokens > this.overflowAt) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `This model's maximum context length is ${this.overflowAt} tokens. However, your messages resulted in ${tokens} tokens.`, type: "invalid_request_error", param: "messages", code: "context_length_exceeded" } }));
          return;
        }
        const sent = JSON.stringify(request.messages);
        if ([...this.refusedPictures].some((picture) => sent.includes(picture))) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "The image data you provided does not represent a valid image.", type: "invalid_request_error", param: null, code: "image_parse_error" } }));
          return;
        }
        const promptTokens = this.options.usage === "estimate" ? tokens : 10;
        const reply = this.script.shift() ?? { text: "(nothing scripted)" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: Record<string, unknown>, finish: string | null = null) => {
          res.write(`data: ${JSON.stringify({ id: "chatcmpl-scripted", object: "chat.completion.chunk", created: 0, model: SCRIPTED_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        };
        if ("reasoning" in reply && reply.reasoning) chunk({ role: "assistant", reasoning_content: reply.reasoning, reasoning: reply.reasoning });
        if ("drop" in reply) {
          chunk({ role: "assistant", content: reply.drop });
          setTimeout(() => req.socket.destroy(), 50);
          return;
        }
        if (!("calls" in reply)) {
          chunk({ role: "assistant", content: reply.text });
          chunk({}, "stop");
        } else {
          chunk({
            role: "assistant",
            content: reply.text ?? "",
            tool_calls: reply.calls.map((call, index) => ({ index, id: `call_${this.nextCall++}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } })),
          });
          if (reply.cut) {
            setTimeout(() => req.socket.destroy(), 50);
            return;
          }
          chunk({}, "tool_calls");
        }
        res.write(`data: ${JSON.stringify({ id: "chatcmpl-scripted", object: "chat.completion.chunk", created: 0, model: SCRIPTED_MODEL, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}
