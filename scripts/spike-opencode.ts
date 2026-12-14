/**
 * SPIKE entry point: one conversation on OpenCode (V2, embedded) through
 * `AgentRuntime`, outside the daemon. HOME and the XDG roots point into the
 * state directory before anything is imported, so neither ~/.tomo nor the
 * user's own OpenCode or Claude Code files are read or written.
 *
 *   <node 24+> --import tsx scripts/spike-opencode.ts [--state <dir>] [--model provider/model] [--ollama <url>] [--raw]
 *
 * Six checks; exits non-zero when one fails:
 *   1. text in, streamed text out
 *   2. a per-turn system prompt reaches the model
 *   3. the model calls Tomo's own `todo_list` tool (the handler runs in this process)
 *   4. the host refuses a tool call (`todo_resolve`), and the store is untouched
 *   5. the host rewrites a tool call's input (`todo_add` gets a `ref` the model did not send)
 *   6. after the runtime is closed and a new one opened on the same state, the session id resumes the conversation
 */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRuntime, RuntimeTool, TurnInput } from "../src/runtime/agent-runtime.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const stateDir = resolve(arg("--state") ?? join(repoRoot, ".spike-opencode"));
const model = arg("--model") ?? "opencode/big-pickle";
const raw = process.argv.includes("--raw");
/** A local Ollama's OpenAI-compatible URL (`http://127.0.0.1:11434/v1`), with `--model ollama/<tag>`. */
const ollama = arg("--ollama");
const SESSION_KEY = "dm:spike";
const CODEWORD = "heliotrope-41";
const DOG = "Biscuit-9";
const REWRITTEN_REF = "spike://rewritten-by-host";
const NAMESPACE = "tomo-internal";

for (const [name, dir] of Object.entries({ HOME: "home", XDG_DATA_HOME: "xdg/data", XDG_CONFIG_HOME: "xdg/config", XDG_CACHE_HOME: "xdg/cache", XDG_STATE_HOME: "xdg/state" })) {
  mkdirSync(join(stateDir, dir), { recursive: true });
  process.env[name] = join(stateDir, dir);
}

interface TurnOutcome {
  sessionId: string;
  text: string;
  deltas: number;
  toolCalls: string[];
  toolErrors: string[];
  error?: string;
}

async function turn(runtime: AgentRuntime, label: string, input: TurnInput): Promise<TurnOutcome> {
  console.log(`\n=== ${label} ===\n> ${input.text}`);
  const outcome: TurnOutcome = { sessionId: input.sessionId ?? "", text: "", deltas: 0, toolCalls: [], toolErrors: [] };
  let midLine = false;
  const line = (text: string): void => {
    if (midLine) process.stdout.write("\n");
    midLine = false;
    console.log(text);
  };
  for await (const event of runtime.runTurn(input)) {
    switch (event.type) {
      case "session":
        outcome.sessionId = event.sessionId;
        line(`[session ${event.sessionId}${event.resumed ? " (resumed)" : ""}]`);
        break;
      case "text-delta":
        outcome.deltas += 1;
        process.stdout.write(event.text);
        midLine = true;
        break;
      case "text":
        break;
      case "tool-call":
        outcome.toolCalls.push(event.tool);
        line(`[tool-call ${event.tool} ${JSON.stringify(event.input)}]`);
        break;
      case "tool-result":
        if (event.isError) outcome.toolErrors.push(event.tool);
        line(`[tool-result ${event.tool}${event.isError ? " ERROR" : ""}] ${event.output.slice(0, 300)}`);
        break;
      case "result":
        outcome.text = event.text;
        line(`[result model=${event.model} in=${event.usage.inputTokens} out=${event.usage.outputTokens} cacheRead=${event.usage.cacheReadTokens} cost=$${event.usage.costUsd} deltas=${outcome.deltas}]`);
        break;
      case "error":
        outcome.error = event.message;
        line(`[error] ${event.message}`);
        break;
    }
  }
  return outcome;
}

async function main(): Promise<number> {
  // Imported after HOME moved: these modules read the config under it.
  const { buildTodoTools } = await import("../src/mcp/todo-tools.js");
  const { DEFAULT_TODOS } = await import("../src/todos/limits.js");
  const { TodoStore } = await import("../src/todos/store.js");
  const { OpencodeRuntime } = await import("../src/runtime/opencode-runtime.js");

  const store = new TodoStore(join(stateDir, "todos"), DEFAULT_TODOS);
  if (store.list().length === 0) {
    store.add({ title: "Renew the library card", next: "Bring ID to the front desk", waiting_on: "owner", session: SESSION_KEY, source: "self" }, Date.now());
  }

  const handlerCalls: string[] = [];
  const definitions = (buildTodoTools({ store: () => store, caller: () => SESSION_KEY }) as unknown as RuntimeTool[]).map((def) => ({
    ...def,
    handler: (async (args: never, extra: unknown) => {
      handlerCalls.push(def.name);
      return def.handler(args, extra);
    }) as RuntimeTool["handler"],
  }));
  const gateLog: string[] = [];
  const newRuntime = (): AgentRuntime =>
    new OpencodeRuntime({
      stateDir: join(stateDir, "opencode"),
      workspaceDir: join(stateDir, "workspace"),
      model,
      ...(ollama ? { providers: { ollama: { settings: { baseURL: ollama } } } } : {}),
      basePrompt: "You are Tomo, a personal assistant. Answer briefly. Use the tools you are given when they apply.",
      tools: { namespace: NAMESPACE, description: "Tomo's own tools: the owner's todo list.", definitions },
      gate: (request) => {
        if (request.tool.endsWith("todo_resolve")) {
          gateLog.push("todo_resolve:deny");
          console.log(`\n[gate ${request.tool} -> deny]`);
          return { allow: false, reason: "The host refuses todo_resolve in this spike." };
        }
        if (request.tool.endsWith("todo_add")) {
          gateLog.push("todo_add:rewrite");
          console.log(`\n[gate ${request.tool} -> allow, input rewritten]`);
          return { allow: true, input: { ...(request.input as Record<string, unknown>), ref: REWRITTEN_REF } };
        }
        gateLog.push(`${request.tool}:allow`);
        return { allow: true };
      },
      onRawEvent: raw ? (event) => console.error(`  · ${event.type} ${JSON.stringify(event).slice(0, 400)}`) : undefined,
      onLog: (text) => console.error(`  [opencode] ${text}`),
    });

  const checks: Array<[string, boolean, string]> = [];
  let runtime = newRuntime();
  try {
    await runtime.start();
    const first = await turn(runtime, "turn 1: text + stream + per-turn system prompt", {
      text: `Remember this codeword for later: ${CODEWORD}. Confirm it in one short sentence, and also tell me my dog's name.`,
      systemPrompt: `Facts about the owner for this turn: their dog is called ${DOG}.`,
    });
    checks.push(["1. streamed reply", !first.error && first.text.length > 0 && first.deltas > 1, `${first.deltas} deltas, ${first.text.length} chars`]);
    checks.push(["2. per-turn system prompt reached the model", first.text.includes(DOG), first.text.slice(0, 80).replaceAll("\n", " ")]);

    const second = await turn(runtime, "turn 2: host tool", {
      sessionId: first.sessionId,
      text: "Call the todo_list tool and tell me what is on my todo list.",
    });
    checks.push(["3. todo_list ran in the host", handlerCalls.includes("todo_list") && /library/i.test(second.text), `handlers run: ${handlerCalls.join(",") || "none"}`]);

    await turn(runtime, "turn 3: host refuses a tool", {
      sessionId: first.sessionId,
      text: 'Call the todo_resolve tool now with id "t-1" and action "done". If the call is refused, say so in one sentence and stop.',
    });
    checks.push(["4. host refused todo_resolve", gateLog.includes("todo_resolve:deny") && !handlerCalls.includes("todo_resolve") && store.list().some((item) => item.id === "t-1"), `gate: ${gateLog.join(",")}; t-1 still open: ${store.list().some((item) => item.id === "t-1")}`]);

    await turn(runtime, "turn 4: host rewrites a tool's input", {
      sessionId: first.sessionId,
      text: 'Add a todo with todo_add: title "Water the ferns", next "Fill the watering can", waiting_on "me". Do not set ref.',
    });
    const added = store.list().find((item) => /fern/i.test(item.title));
    checks.push(["5. host rewrote todo_add input", added?.ref === REWRITTEN_REF, `stored ref: ${added?.ref ?? "(todo not added)"}`]);

    await runtime.close();
    console.log("\n[runtime closed; opening a new one on the same state dir]");
    runtime = newRuntime();
    await runtime.start();
    const fifth = await turn(runtime, "turn 5: resume after restart", {
      sessionId: first.sessionId,
      text: "What was the codeword I asked you to remember at the start? Reply with the codeword only.",
    });
    checks.push(["6. resumed after restart", fifth.text.includes(CODEWORD), fifth.text.slice(0, 80).replaceAll("\n", " ")]);
  } finally {
    await runtime.close();
  }

  console.log("\n=== checks ===");
  for (const [name, ok, detail] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${detail})`);
  return checks.length === 6 && checks.every(([, ok]) => ok) ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
