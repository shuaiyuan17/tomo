import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parentPort } from "node:worker_threads";
import ts from "typescript";

// The TypeScript compiler, on a thread of its own: the code behind
// `SourceIndex` (audience-registry.ts), which starts this file as a worker
// and asks it by message. A test run under coverage counts every block of
// every script its thread runs, the compiler's included, and the compiler
// then takes several times as long: a program over src/ that builds in 1.4 s
// took 21 s. A worker thread is not counted. Node runs this file as it is
// written, types stripped, so it holds only syntax that can be erased (no
// parameter properties, no enums) and imports nothing of the repository's.

const SRC = join(import.meta.dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

/** The `Channel` methods that put something in front of people. */
export const CHANNEL_OUTBOUND = ["send", "sendGroup", "sendVoice", "setChatTitle", "reactToMessage", "editMessage", "unsendMessage", "retractBlock"] as const;

/** A call site: `file:line` relative to the root, and its first argument's string literal type, if it has one. */
export interface CallSite { at: string; file: string; literal?: string }

/**
 * One type-checked program over a source tree (src/, or a fixture tree with
 * its own `channels/types.ts`). Building it takes about 1.5 s for src/.
 */
class SourceIndex {
  private readonly program: ts.Program;
  private readonly checker: ts.TypeChecker;
  private readonly files: ts.SourceFile[];

  readonly root: string;

  constructor(root = SRC) {
    this.root = root;
    this.program = ts.createProgram({
      rootNames: sourceFiles(root),
      options: { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true, skipLibCheck: true, noEmit: true, types: ["node"] },
    });
    this.checker = this.program.getTypeChecker();
    this.files = this.program.getSourceFiles().filter((f) => !f.isDeclarationFile && f.fileName.startsWith(root + "/"));
  }

  private rel(file: ts.SourceFile): string { return relative(this.root, file.fileName); }

  private site(file: ts.SourceFile, node: ts.Node, arg?: ts.Expression): CallSite {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const type = arg && this.checker.getTypeAtLocation(arg);
    return { at: `${this.rel(file)}:${line}`, file: this.rel(file), ...(type?.isStringLiteral() ? { literal: type.value } : {}) };
  }

  private each(visit: (node: ts.Node, file: ts.SourceFile) => void, files = this.files): void {
    for (const file of files) {
      const walk = (node: ts.Node) => { visit(node, file); ts.forEachChild(node, walk); };
      walk(file);
    }
  }

  private declared(file: string, name: string): ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.ClassDeclaration {
    const source = this.files.find((f) => this.rel(f) === file);
    let found: ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.ClassDeclaration | undefined;
    if (source) ts.forEachChild(source, (n) => { if ((ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isClassDeclaration(n)) && n.name?.text === name) found = n; });
    if (!found) throw new Error(`no type ${name} in ${file}`);
    return found;
  }

  /** The type a declaration names: a class's instance type, an interface's or an alias's type. */
  private typeNamed(file: string, name: string): ts.Type {
    const declaration = this.declared(file, name);
    if (ts.isClassDeclaration(declaration)) return this.checker.getDeclaredTypeOfSymbol(this.checker.getSymbolAtLocation(declaration.name!)!);
    return this.checker.getTypeAtLocation(declaration);
  }

  /** The members of a union of string literals, `export type <name> = "a" | "b"`, as the checker sees it. */
  stringUnion(file: string, name: string): string[] {
    const type = this.checker.getTypeAtLocation(this.declared(file, name));
    const members = type.isUnion() ? type.types : [type];
    return members.flatMap((t) => (t.isStringLiteral() ? [t.value] : []));
  }

  /**
   * Calls to a function named `name` (by its identifier), with the first
   * argument's literal type: a string in any quoting, a template without
   * substitutions, or a constant holding one. A call whose first argument has
   * no literal type comes back without `literal`.
   */
  callsTo(...names: string[]): CallSite[] {
    const out: CallSite[] = [];
    this.each((node, file) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.includes(node.expression.text)) out.push(this.site(file, node, node.arguments[0]));
    });
    return out;
  }

  /** The methods of the `Channel` interface in channels/types.ts (its members that can be called). */
  channelMethods(): string[] {
    const declaration = this.declared("channels/types.ts", "Channel");
    return this.checker.getTypeAtLocation(declaration).getProperties()
      .filter((p) => this.checker.getNonNullableType(this.checker.getTypeOfSymbolAtLocation(p, declaration)).getCallSignatures().length > 0)
      .map((p) => p.name);
  }

  /**
   * Every access to an outbound method outside channels/, on a receiver a
   * `Channel` could be passed as: `x.send(`, `x.editMessage!(`,
   * `x.reactToMessage?.(`, `getChannel(k)?.send(`, a structural slice
   * (`{ sendVoice?(…) }`), any variable name. Misses only a method reached
   * without a property access (`x["send"]`, a destructured method).
   */
  channelOutletModules(): Map<string, number> {
    return this.memberAccessModules("channels/types.ts", "Channel", CHANNEL_OUTBOUND, (file) => file.startsWith("channels/"));
  }

  /**
   * Every access to one of `methods`, outside the files `skip` names, on a
   * receiver an instance of the class, interface or alias `name` (declared in
   * `file`) could be passed as, by module. The same reach and misses as
   * {@link channelOutletModules}.
   */
  memberAccessModules(file: string, name: string, methods: readonly string[], skip: (file: string) => boolean = () => false): Map<string, number> {
    const target = this.typeNamed(file, name);
    const out = new Map<string, number>();
    const files = this.files.filter((f) => !skip(this.rel(f)));
    this.each((node, source) => {
      if (!ts.isPropertyAccessExpression(node) || !methods.includes(node.name.text)) return;
      const receiver = this.checker.getNonNullableType(this.checker.getTypeAtLocation(node.expression));
      if (receiver.flags & ts.TypeFlags.Any || !this.checker.isTypeAssignableTo(target, receiver)) return;
      out.set(this.rel(source), (out.get(this.rel(source)) ?? 0) + 1);
    }, files);
    return out;
  }

  /** The string literal values of property `prop` across the members of the union `name` in `file` (a tagged union's tags). */
  unionTags(file: string, name: string, prop: string): string[] {
    const type = this.typeNamed(file, name);
    const members = type.isUnion() ? type.types : [type];
    return members.flatMap((member) => {
      const symbol = member.getProperty(prop);
      const value = symbol && this.checker.getTypeOfSymbol(symbol);
      return value?.isStringLiteral() ? [value.value] : [];
    });
  }
}

/** The titles of a test file's it()/test() calls (`.skip`, `.only`, `.each(...)` included), read from its syntax tree. */
export function testTitles(text: string): string[] {
  const out: string[] = [];
  const root = (e: ts.Expression): ts.Expression => (ts.isCallExpression(e) ? root(e.expression) : ts.isPropertyAccessExpression(e) ? root(e.expression) : e);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = root(node.expression);
      const first = node.arguments[0];
      if (ts.isIdentifier(callee) && (callee.text === "it" || callee.text === "test") && first) {
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) out.push(first.text);
        // A title built in a loop: its fixed text, each substitution shown as `${…}`.
        else if (ts.isTemplateExpression(first)) out.push(first.head.text + first.templateSpans.map((span) => `\${…}${span.literal.text}`).join(""));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("t.ts", text, ts.ScriptTarget.ES2022, true));
  return out;
}

/**
 * What the thread is asked, with its arguments: a method of the index over
 * `root` (the first question about a root builds its program; "build" asks
 * nothing more), or "testTitles", which needs no program.
 */
export interface IndexRequest { id: number; root: string | undefined; method: QueryName | "build" | "testTitles"; args: unknown[] }
/** Its answer: the method's result, or the message of what it threw. */
export type IndexReply = { id: number; result: unknown } | { id: number; error: string };

const QUERIES = ["stringUnion", "callsTo", "channelMethods", "channelOutletModules", "memberAccessModules", "unionTags"] as const;
export type QueryName = (typeof QUERIES)[number];
/** The index's queries, by name, as the facade in audience-registry.ts offers them. */
export type Queries = Pick<SourceIndex, QueryName>;

const indexes = new Map<string | undefined, SourceIndex>();
function answer(method: IndexRequest["method"], root: string | undefined, args: unknown[]): unknown {
  if (method === "testTitles") return testTitles(args[0] as string);
  if (method !== "build" && !QUERIES.includes(method)) throw new Error(`no query ${String(method)}`);
  const index = indexes.get(root) ?? indexes.set(root, new SourceIndex(root)).get(root)!;
  return method === "build" ? undefined : (index[method] as (...a: unknown[]) => unknown)(...args);
}

if (parentPort) {
  const port = parentPort;
  port.on("message", ({ id, root, method, args }: IndexRequest) => {
    try {
      port.postMessage({ id, result: answer(method, root, args) } satisfies IndexReply);
    } catch (err) {
      port.postMessage({ id, error: err instanceof Error ? (err.stack ?? err.message) : String(err) } satisfies IndexReply);
    }
  });
}
