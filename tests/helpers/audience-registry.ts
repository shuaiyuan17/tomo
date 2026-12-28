import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

// The registries the audience matrix's meta tests hold the rows to, read from
// the source with the TypeScript type-checker where the code has no runtime
// list: the tools `defineTool` makes, the `TomoEventType` and `SessionKind`
// unions, the `Channel` interface's methods, every place outside
// src/channels/ that calls a channel's outbound method, and every call that
// puts an owner mark on a note. Each says what it would miss.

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
export class SourceIndex {
  private readonly program: ts.Program;
  private readonly checker: ts.TypeChecker;
  private readonly files: ts.SourceFile[];

  constructor(readonly root = SRC) {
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

/** The names `defineTool` calls make, by file, and the calls whose name has no literal type (`file:line`). */
export function definedTools(index: SourceIndex): { byFile: Map<string, string[]>; unresolved: string[] } {
  const byFile = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const call of index.callsTo("defineTool")) {
    if (call.file === join("mcp", "define-tool.ts")) continue;
    if (call.literal === undefined) { unresolved.push(call.at); continue; }
    byFile.set(call.file, [...new Set([...(byFile.get(call.file) ?? []), call.literal])].sort());
  }
  return { byFile, unresolved };
}
