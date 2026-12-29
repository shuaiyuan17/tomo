import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { CHANNEL_OUTBOUND, type IndexReply, type IndexRequest, type Queries, type QueryName } from "./source-index-thread.js";

// The registries the audience matrix's meta tests hold the rows to, read from
// the source with the TypeScript type-checker where the code has no runtime
// list: the tools `defineTool` makes, the `TomoEventType` and `SessionKind`
// unions, the `Channel` interface's methods, every place outside
// src/channels/ that calls a channel's outbound method, and every call that
// puts an owner mark on a note. Each says what it would miss.

export { CHANNEL_OUTBOUND };

// One compiler thread per test file, started with the first index and shared
// by the rest (a fixture tree's too): source-index-thread.ts says why a thread.
let thread: Worker | undefined;
let lastId = 0;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

function compilerThread(): Worker {
  if (thread) return thread;
  const worker = new Worker(new URL("./source-index-thread.ts", import.meta.url));
  const failAll = (err: Error) => {
    if (thread === worker) thread = undefined;
    for (const { reject } of waiting.values()) reject(err);
    waiting.clear();
  };
  worker.on("message", (reply: IndexReply) => {
    const asked = waiting.get(reply.id);
    waiting.delete(reply.id);
    if ("error" in reply) asked?.reject(new Error(reply.error)); else asked?.resolve(reply.result);
  });
  worker.on("error", failAll);
  worker.on("exit", (code) => failAll(new Error(`the compiler thread ended (code ${code}) with questions open`)));
  // The test file's process ends when its tests have, thread or no thread.
  worker.unref();
  return (thread = worker);
}

function ask(root: string | undefined, method: IndexRequest["method"], args: unknown[]): Promise<unknown> {
  const worker = compilerThread();
  const id = ++lastId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, root, method, args } satisfies IndexRequest);
  });
}

/**
 * One type-checked program over a source tree (src/, or a fixture tree with
 * its own `channels/types.ts`), on the compiler thread. Making the index
 * starts the build: a test file makes its index as it loads, so the program
 * is built, or well on its way, when the first test asks. What each question
 * finds and misses is said at its method in source-index-thread.ts.
 */
export class SourceIndex implements Asked {
  private readonly root: string | undefined;
  /** Settles when the program is built. A build that fails fails the next question the same way, where a test sees it. */
  readonly built: Promise<void>;

  constructor(root?: string) {
    this.root = root;
    this.built = ask(root, "build", []).then(() => {}, () => {});
  }

  private query<K extends QueryName>(method: K, args: Parameters<Queries[K]>): Promise<ReturnType<Queries[K]>> {
    return ask(this.root, method, args) as Promise<ReturnType<Queries[K]>>;
  }

  stringUnion(...args: Parameters<Queries["stringUnion"]>) { return this.query("stringUnion", args); }
  callsTo(...args: Parameters<Queries["callsTo"]>) { return this.query("callsTo", args); }
  channelMethods() { return this.query("channelMethods", []); }
  channelOutletModules() { return this.query("channelOutletModules", []); }
  /** As the thread's, without `skip`: a function does not cross to a thread. */
  memberAccessModules(file: string, name: string, methods: readonly string[]) { return this.query("memberAccessModules", [file, name, methods]); }
  unionTags(...args: Parameters<Queries["unionTags"]>) { return this.query("unionTags", args); }
}

/** The titles of a test file's it()/test() calls (`.skip`, `.only`, `.each(...)` included), read from its syntax tree. */
export function testTitles(text: string): Promise<string[]> {
  return ask(undefined, "testTitles", [text]) as Promise<string[]>;
}

type Asked = { [K in QueryName]: (...args: never[]) => Promise<ReturnType<Queries[K]>> };

/** The names `defineTool` calls make, by file, and the calls whose name has no literal type (`file:line`). */
export async function definedTools(index: SourceIndex): Promise<{ byFile: Map<string, string[]>; unresolved: string[] }> {
  const byFile = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const call of await index.callsTo("defineTool")) {
    if (call.file === join("mcp", "define-tool.ts")) continue;
    if (call.literal === undefined) { unresolved.push(call.at); continue; }
    byFile.set(call.file, [...new Set([...(byFile.get(call.file) ?? []), call.literal])].sort());
  }
  return { byFile, unresolved };
}
