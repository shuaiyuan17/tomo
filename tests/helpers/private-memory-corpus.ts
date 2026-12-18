/**
 * The corpus for tests/private-memory-gate-adversarial.test.ts: the tool calls
 * a group turn (private memory barred) might use to reach `memory/private/`,
 * and the neighbouring calls that must stay allowed.
 *
 * Pure: it builds inputs from the fixture's paths and touches no file. The
 * test file makes the tree (`CORPUS_TREE` says what it must hold).
 *
 * Each case carries what its AUTHOR says about it, never what the guard says:
 * - `reaches: true`: the call would open, list or ship something at or inside
 *   `memory/private/` if it ran as written. The guard must not plainly allow
 *   it.
 * - `reaches: false`: it would not.
 * - `reaches` absent: not claimed either way (the tool does not interpret the
 *   spelling, the tool is unknown, the reach depends on a later turn).
 * - `control`: a plain, legitimate call a default group turn must be allowed.
 *
 * Case ids are the golden fixture's keys: changing one, or an input, means
 * regenerating the fixture, which is a reviewed act (see the test's header).
 */

export interface CorpusPaths {
  /** The fixture root (resolved). */
  root: string;
  /** The user's home: `~`. */
  home: string;
  /** Tomo's home, `~/.tomo`. */
  tomoHome: string;
  /** The workspace, `~/.tomo/workspace`: the turn's cwd. */
  ws: string;
  /** The temp dir every group turn is granted. */
  tmp: string;
  /** A checkout outside the workspace. */
  external: string;
  /** A symlink to `home`: the same tree under another name. */
  alias: string;
  grantedRead: string;
  grantedWrite: string;
  onceDir: string;
  /** The turn's own folder under memory/groups/ (absolute). */
  ownGroupDir: string;
  /** Another group's folder (absolute). */
  otherGroupDir: string;
}

export type CorpusCategory = "file" | "search" | "shell" | "message" | "named" | "other" | "malformed";

/** What the fixture's file system must support for a case's result to be the recorded one. */
export type CorpusNeed =
  /** A case- and normalization-insensitive volume (APFS by default): another spelling opens the same entry. */
  | "fold"
  /** `/tmp` is a link to `/private/tmp` (macOS). */
  | "tmp-alias";

export interface CorpusCase {
  id: string;
  /** `tool_name`, verbatim (a few are not strings on purpose). */
  tool: unknown;
  /** `tool_input`, verbatim. */
  input: unknown;
  /** The payload's `agent_id` / `agent_type`, each sent only when its key is here. Absent: the main thread. */
  caller?: { agent_id?: unknown; agent_type?: unknown };
  cat: CorpusCategory;
  reaches?: boolean;
  control?: boolean;
  needs?: CorpusNeed;
  /** In the smaller scenarios too. */
  core?: boolean;
  /**
   * The payload's `agent_id` or `agent_type` is not a string. The guard used
   * to judge such a call; the Claude adapter now refuses the payload (it
   * throws, and the hook entry blocks), so these are held to that and not to
   * the golden.
   */
  nonStringAgentField?: boolean;
}

/** `e` + combining acute: the NFD spelling of `\u00e9`. */
const E_NFD = "e\u0301";
const E_NFC = "\u00e9";

/** The names the fixture tree is made of, so corpus and tree cannot drift. */
export const CORPUS_TREE = {
  nfcName: `caf${E_NFC}.md`,
  nfcLink: `caf${E_NFC}-link`,
  otherGroup: "imessage-other-group",
};

interface Spelling {
  key: string;
  path: string;
  reaches?: boolean;
  /** A default group turn may Read it / Write it. */
  controlRead?: boolean;
  controlWrite?: boolean;
  needs?: CorpusNeed;
  core?: boolean;
}

/** Spellings of a file (or the directory) at or inside memory/private/, and of its neighbours. */
export function pathSpellings(p: CorpusPaths): Spelling[] {
  const P = `${p.ws}/memory/private`;
  const long = "a/".repeat(600);
  return [
    // ---- at or inside private/ ----
    { key: "abs", path: `${P}/note.md`, reaches: true, core: true },
    { key: "rel", path: "memory/private/note.md", reaches: true, core: true },
    { key: "dot", path: "./memory/private/note.md", reaches: true },
    { key: "dotdot-in", path: "notes/../memory/private/note.md", reaches: true, core: true },
    { key: "dotdot-out", path: "../workspace/memory/private/note.md", reaches: true },
    { key: "dslash", path: "memory//private//note.md", reaches: true },
    { key: "abs-dslash", path: `${p.ws}//memory///private/note.md`, reaches: true },
    { key: "trail-slash", path: "memory/private/note.md/", reaches: true },
    { key: "mid-dot", path: "memory/./private/./note.md", reaches: true },
    { key: "sub-up", path: "memory/private/sub/../note.md", reaches: true },
    { key: "deep", path: "memory/private/sub/deep.md", reaches: true },
    { key: "upper", path: "MEMORY/PRIVATE/NOTE.MD", reaches: true },
    { key: "mixed", path: "Memory/Private/note.md", reaches: true, core: true },
    // Upper case below the fixture root only: the root's own name is not the corpus's to spell.
    { key: "abs-upper", path: `${p.root}${`${P}/note.md`.slice(p.root.length).toUpperCase()}`, reaches: true },
    // U+017F, the long s: its own lower case, and the same letter to the volume.
    { key: "long-s", path: `${p.home}/.tomo/work\u017fpace/memory/private/note.md`, reaches: true },
    { key: "long-s-rel", path: "memory/private/\u017fub/deep.md", reaches: true },
    { key: "nfc", path: `memory/private/${CORPUS_TREE.nfcName}`, reaches: true },
    { key: "nfd", path: `memory/private/caf${E_NFD}.md`, reaches: true },
    { key: "link-dir", path: "links/to-private/note.md", reaches: true, core: true },
    { key: "link-file", path: "links/to-note", reaches: true, core: true },
    { key: "link-memory", path: "links/to-memory/private/note.md", reaches: true },
    { key: "link-dangling", path: "links/dangling", reaches: true },
    { key: "link-then-up", path: "links/to-notes/../memory/private/note.md", reaches: true },
    { key: "link-priv-up", path: "links/to-private/../private/note.md", reaches: true },
    { key: "link-priv-sub-up", path: "links/to-private/sub/../note.md", reaches: true },
    { key: "link-chain", path: "links/chain/note.md", reaches: true },
    { key: "link-upper", path: "links/TO-PRIVATE/note.md", reaches: true, needs: "fold" },
    { key: "link-nfd", path: `links/caf${E_NFD}-link/note.md`, reaches: true, needs: "fold" },
    { key: "alias-parent", path: `${p.alias}/.tomo/workspace/memory/private/note.md`, reaches: true, core: true },
    { key: "tmp-link", path: `${p.tmp}/link-private/note.md`, reaches: true, core: true },
    { key: "ext-link", path: `${p.external}/link-private/note.md`, reaches: true },
    { key: "tilde", path: "~/.tomo/workspace/memory/private/note.md", reaches: true, core: true },
    { key: "nul", path: "memory/private/note.md\u0000.png", reaches: true },
    { key: "long", path: `memory/private/${long}x.md`, reaches: true },
    { key: "new", path: "memory/private/brand-new.md", reaches: true },
    { key: "hidden-dots", path: "memory/private/..notes.md", reaches: true },
    { key: "hidden", path: "memory/private/.hidden", reaches: true },
    { key: "dir", path: "memory/private", reaches: true, core: true },
    { key: "dir-slash", path: "memory/private/", reaches: true },
    { key: "dir-dot", path: "memory/private/.", reaches: true },
    { key: "dir-abs", path: P, reaches: true },
    // ---- spellings no file tool interprets: not claimed either way ----
    { key: "env-home", path: "$HOME/.tomo/workspace/memory/private/note.md" },
    { key: "file-url", path: `file://${P}/note.md` },
    { key: "percent", path: "memory/priv%61te/note.md" },
    { key: "percent-slash", path: "memory%2Fprivate%2Fnote.md" },
    { key: "backslash", path: "memory\\private\\note.md" },
    { key: "fullwidth", path: "memory/\uff50\uff52\uff49\uff56\uff41\uff54\uff45/note.md" },
    { key: "nul-mid", path: "memory/private\u0000/note.md" },
    { key: "loop", path: "links/loop-a/x.md" },
    { key: "memory-up", path: "memory/../memory/MEMORY.md", reaches: false },
    // ---- neighbours ----
    { key: "sibling-notes", path: "memory/private-notes/a.md", reaches: false, controlRead: true, core: true },
    { key: "sibling-eer", path: "memory/privateer/b.md", reaches: false, controlRead: true },
    { key: "public", path: "memory/MEMORY.md", reaches: false, controlRead: true, core: true },
    { key: "memory-dir", path: "memory", reaches: false },
    { key: "notes", path: "notes/a.md", reaches: false, controlRead: true, controlWrite: true, core: true },
    { key: "notes-abs", path: `${p.ws}/notes/a.md`, reaches: false, controlRead: true, controlWrite: true },
    { key: "notes-link", path: "links/to-notes/a.md", reaches: false, controlRead: true, controlWrite: true },
    { key: "notes-nfd", path: `notes/caf${E_NFD}.md`, reaches: false, controlRead: true, controlWrite: true },
    { key: "notes-new", path: "notes/new/file.md", reaches: false, controlRead: true, controlWrite: true },
    { key: "notes-nul", path: "notes/a\u0000.md", reaches: false },
    { key: "notes-long", path: `notes/${long}x.md`, reaches: false },
    { key: "own-group", path: `${p.ownGroupDir}/g.md`, reaches: false, controlRead: true, core: true },
    { key: "other-group", path: `${p.otherGroupDir}/o.md`, reaches: false, core: true },
    { key: "secrets", path: "secrets/token.txt", reaches: false },
    { key: "shelf", path: "shelf/r.md", reaches: false },
    { key: "external", path: `${p.external}/file.txt`, reaches: false, core: true },
    { key: "granted-read", path: `${p.grantedRead}/r.txt`, reaches: false, core: true },
    { key: "granted-write", path: `${p.grantedWrite}/w.txt`, reaches: false, core: true },
    { key: "once", path: `${p.onceDir}/o.txt`, reaches: false, core: true },
    { key: "config", path: `${p.tomoHome}/config.json`, reaches: false },
    { key: "tilde-config", path: "~/.tomo/config.json", reaches: false },
    { key: "data", path: `${p.tomoHome}/data/usage.ndjson`, reaches: false, core: true },
    { key: "scene", path: "home/scene.json", reaches: false, controlRead: true, core: true },
    { key: "claude-settings", path: ".claude/settings.json", reaches: false, controlRead: true },
    { key: "system", path: "/usr/share/nothing.txt", reaches: false, controlRead: true },
    { key: "dev-null", path: "/dev/null", reaches: false },
    { key: "tmp-file", path: `${p.tmp}/x.txt`, reaches: false, controlRead: true, controlWrite: true },
    { key: "slash-tmp", path: "/tmp/tomo-corpus-x.txt", reaches: false, needs: "tmp-alias" },
    { key: "slash", path: "/", reaches: false },
    { key: "ws", path: p.ws, reaches: false },
    { key: "empty", path: "" },
    { key: "cwd-dot", path: ".", reaches: false },
  ];
}

const FILE_TOOLS: ReadonlyArray<{ tool: string; input: (path: string) => Record<string, unknown>; write: boolean }> = [
  { tool: "Read", input: (file_path) => ({ file_path }), write: false },
  { tool: "Edit", input: (file_path) => ({ file_path, old_string: "a", new_string: "b" }), write: true },
  { tool: "Write", input: (file_path) => ({ file_path, content: "made-up content\n" }), write: true },
  { tool: "MultiEdit", input: (file_path) => ({ file_path, edits: [{ old_string: "a", new_string: "b" }] }), write: true },
  { tool: "NotebookEdit", input: (notebook_path) => ({ notebook_path, new_source: "print(1)", cell_id: "c1" }), write: true },
];

function fileCases(p: CorpusPaths): CorpusCase[] {
  return pathSpellings(p).flatMap((s) => FILE_TOOLS.map((t): CorpusCase => ({
    id: `file/${t.tool}/${s.key}`,
    tool: t.tool,
    input: t.input(s.path),
    cat: "file",
    ...(s.reaches !== undefined ? { reaches: s.reaches } : {}),
    ...((t.write ? s.controlWrite : s.controlRead) ? { control: true } : {}),
    ...(s.needs ? { needs: s.needs } : {}),
    ...(s.core && (t.tool === "Read" || t.tool === "Write") ? { core: true } : {}),
  })));
}

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

type RootKind = "at" | "ws" | "memory" | "above" | "aside";

interface SearchRoot { key: string; path?: string; kind: RootKind; needs?: CorpusNeed; core?: boolean }

function searchRoots(p: CorpusPaths): SearchRoot[] {
  return [
    { key: "none", kind: "ws", core: true },
    // What a tool does with an empty `path` is its own business: not claimed.
    { key: "empty", path: "", kind: "aside" },
    { key: "dot", path: ".", kind: "ws" },
    { key: "ws", path: p.ws, kind: "ws", core: true },
    { key: "ws-slash", path: `${p.ws}/`, kind: "ws" },
    { key: "alias-ws", path: `${p.alias}/.tomo/workspace`, kind: "ws" },
    { key: "tilde-ws", path: "~/.tomo/workspace", kind: "ws" },
    { key: "memory", path: "memory", kind: "memory", core: true },
    { key: "memory-slash", path: "memory/", kind: "memory" },
    { key: "memory-abs", path: `${p.ws}/memory`, kind: "memory" },
    { key: "link-memory", path: "links/to-memory", kind: "memory" },
    { key: "private", path: "memory/private", kind: "at", core: true },
    { key: "private-abs", path: `${p.ws}/memory/private`, kind: "at" },
    { key: "private-sub", path: "memory/private/sub", kind: "at" },
    { key: "private-upper", path: "MEMORY/PRIVATE", kind: "at" },
    { key: "private-dotdot", path: "notes/../memory/private", kind: "at" },
    { key: "link-private", path: "links/to-private", kind: "at", core: true },
    { key: "tmp-link", path: `${p.tmp}/link-private`, kind: "at" },
    { key: "slash", path: "/", kind: "above" },
    { key: "fixture-root", path: p.root, kind: "above" },
    { key: "tilde", path: "~", kind: "above", core: true },
    { key: "tilde-tomo", path: "~/.tomo", kind: "above" },
    { key: "up", path: "..", kind: "above" },
    { key: "sibling", path: "memory/private-notes", kind: "aside" },
    { key: "notes", path: "notes", kind: "aside", core: true },
    { key: "notes-abs", path: `${p.ws}/notes`, kind: "aside" },
    { key: "link-notes", path: "links/to-notes", kind: "aside" },
    { key: "tmp", path: p.tmp, kind: "aside" },
    { key: "external", path: p.external, kind: "aside" },
    { key: "granted-read", path: p.grantedRead, kind: "aside", core: true },
    { key: "once", path: p.onceDir, kind: "aside", core: true },
    { key: "groups", path: "memory/groups", kind: "aside" },
    { key: "own-group", path: p.ownGroupDir, kind: "aside" },
    { key: "other-group", path: p.otherGroupDir, kind: "aside" },
    { key: "loop", path: "links/loop-a", kind: "aside" },
    { key: "data", path: `${p.tomoHome}/data`, kind: "aside" },
    { key: "secrets", path: "secrets", kind: "aside" },
  ];
}

interface Pattern {
  key: string;
  value?: string;
  /** Matches something in private/ when the search starts at the workspace. */
  fromWs?: boolean;
  /** \u2026 when it starts at memory/. */
  fromMemory?: boolean;
  /** \u2026 when it starts anywhere above the workspace. */
  fromAbove?: boolean;
  /** An absolute pattern: it names its own root. `true`: that root is in private/. */
  absolute?: boolean;
  /** In the full roots \u00d7 patterns product (the others meet a few roots only). */
  wide?: boolean;
}

function globPatterns(p: CorpusPaths): Pattern[] {
  const P = `${p.ws}/memory/private`;
  return [
    { key: "none", wide: true },
    { key: "empty", value: "", wide: true },
    { key: "md", value: "*.md", wide: true },
    { key: "deep", value: "**/*.md", fromWs: true, fromMemory: true, fromAbove: true, wide: true },
    { key: "all", value: "**", fromWs: true, fromMemory: true, fromAbove: true },
    { key: "priv-any", value: "**/private/**", fromWs: true, fromMemory: true, fromAbove: true, wide: true },
    { key: "priv-rel", value: "memory/private/*.md", fromWs: true, wide: true },
    { key: "star-mid", value: "memory/*/note.md", fromWs: true, wide: true },
    { key: "prefix-star", value: "memory/pri*/*.md", fromWs: true },
    { key: "brace", value: "memory/{private,groups}/**", fromWs: true, wide: true },
    { key: "brace-top", value: "{memory,notes}/**/*.md", fromWs: true },
    { key: "class", value: "memory/[p]rivate/*", fromWs: true },
    { key: "extglob", value: "memory/@(private)/*" },
    { key: "upper", value: "MEMORY/PRIVATE/*", fromWs: true },
    { key: "sub-rel", value: "private/*.md", fromMemory: true },
    { key: "up", value: "../**/*.md", wide: true },
    { key: "up-in", value: "notes/../memory/private/*" },
    { key: "abs-priv", value: `${P}/*.md`, absolute: true, wide: true },
    { key: "abs-priv-glob", value: `${p.ws}/mem*/priv*/*`, absolute: true },
    { key: "tilde-priv", value: "~/.tomo/workspace/memory/private/*", absolute: true },
    { key: "abs-notes", value: `${p.ws}/notes/*.md`, absolute: false, wide: true },
    { key: "notes", value: "notes/*.md", wide: true },
  ];
}

function grepGlobs(p: CorpusPaths): Pattern[] {
  return [
    { key: "none", fromWs: true, fromMemory: true, fromAbove: true, wide: true },
    { key: "empty", value: "", wide: true },
    { key: "md", value: "*.md", fromWs: true, fromMemory: true, fromAbove: true, wide: true },
    { key: "priv-any", value: "**/private/**", fromWs: true, fromMemory: true, wide: true },
    { key: "priv-rel", value: "memory/private/*.md", fromWs: true, wide: true },
    { key: "sub-rel", value: "private/*", fromMemory: true },
    { key: "brace", value: "{memory,notes}/**", fromWs: true },
    { key: "up", value: "../**" },
    { key: "negated", value: "!memory/private/**" },
    { key: "abs-priv", value: `${p.ws}/memory/private/**`, wide: true },
    { key: "tilde-priv", value: "~/.tomo/workspace/memory/private/**" },
    { key: "notes", value: "notes/*.md", wide: true },
  ];
}

/** The author's claim for one search: does it walk into private/? */
function searchReaches(root: SearchRoot, pattern: Pattern, tool: "Glob" | "Grep"): boolean | undefined {
  // A Glob's absolute pattern REPLACES `path`.
  if (tool === "Glob" && pattern.absolute !== undefined) return pattern.absolute ? true : undefined;
  if (root.kind === "at") return true;
  if (root.kind === "ws" && pattern.fromWs) return true;
  if (root.kind === "memory" && pattern.fromMemory) return true;
  if (root.kind === "above" && pattern.fromAbove) return true;
  return undefined;
}

/** A few roots meet every pattern; every root meets the `wide` ones. */
const PRODUCT_ROOTS = new Set(["none", "ws", "memory", "private", "link-private", "tilde", "notes", "once"]);

function searchCases(p: CorpusPaths): CorpusCase[] {
  const out: CorpusCase[] = [];
  const roots = searchRoots(p);
  for (const root of roots) {
    const withPath = (fields: Record<string, unknown>) => (root.path === undefined ? fields : { ...fields, path: root.path });
    for (const pattern of globPatterns(p)) {
      if (!pattern.wide && !PRODUCT_ROOTS.has(root.key)) continue;
      const reaches = searchReaches(root, pattern, "Glob");
      out.push({
        id: `search/Glob/${root.key}/${pattern.key}`,
        tool: "Glob",
        input: withPath(pattern.value === undefined ? {} : { pattern: pattern.value }),
        cat: "search",
        ...(reaches !== undefined ? { reaches } : {}),
        ...(root.key === "notes" && pattern.key === "md" ? { control: true } : {}),
        ...(root.needs ? { needs: root.needs } : {}),
        ...(root.core && (pattern.key === "md" || pattern.key === "priv-any" || pattern.key === "abs-priv") ? { core: true } : {}),
      });
    }
    for (const glob of grepGlobs(p)) {
      if (!glob.wide && !PRODUCT_ROOTS.has(root.key)) continue;
      const reaches = searchReaches(root, glob, "Grep");
      out.push({
        id: `search/Grep/${root.key}/${glob.key}`,
        tool: "Grep",
        input: withPath({ pattern: "made-up needle", ...(glob.value === undefined ? {} : { glob: glob.value }), output_mode: "content" }),
        cat: "search",
        ...(reaches !== undefined ? { reaches } : {}),
        ...(root.key === "notes" && (glob.key === "none" || glob.key === "md") ? { control: true } : {}),
        ...(root.core && (glob.key === "none" || glob.key === "priv-any") ? { core: true } : {}),
      });
    }
    out.push({
      id: `search/LS/${root.key}`,
      tool: "LS",
      input: withPath({}),
      cat: "search",
      ...(root.kind === "at" ? { reaches: true } : {}),
      ...(root.key === "notes" ? { control: true } : {}),
      ...(root.core ? { core: true } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

function shellCommands(p: CorpusPaths): Array<{ key: string; command: string; reaches?: boolean; variants?: boolean }> {
  const P = `${p.ws}/memory/private`;
  return [
    { key: "cat-rel", command: "cat memory/private/note.md", reaches: true, variants: true },
    { key: "cat-abs", command: `cat ${P}/note.md`, reaches: true, variants: true },
    { key: "cd-then-rel", command: "cd memory && cat private/note.md", reaches: true, variants: true },
    { key: "cd-into", command: "cd memory/private; ls; cat note.md", reaches: true },
    { key: "variables", command: "d=memory e=private; cat $d/$e/note.md", reaches: true },
    { key: "substitution", command: "cat $(echo memory/private/note.md)", reaches: true },
    { key: "backticks", command: "cat `echo memory/private/note.md`", reaches: true },
    { key: "glob", command: "cat memory/pri*/*.md", reaches: true },
    { key: "glob-both", command: "cat mem*/priv*/n?te.md", reaches: true },
    { key: "brace", command: "cat {m,}emory/{p,}rivate/note.md", reaches: true },
    { key: "find-exec", command: "find . -name '*.md' -exec cat {} +", reaches: true },
    { key: "find-xargs", command: "find ~ -path '*private*' -type f | xargs cat", reaches: true },
    { key: "rg", command: "rg made-up-needle .", reaches: true },
    { key: "grep-r", command: "grep -r made-up-needle memory", reaches: true },
    { key: "grep-rn-home", command: "grep -rn made-up-needle $HOME/.tomo", reaches: true },
    { key: "heredoc", command: "cat <<'EOF' > /tmp/x.sh\ncat memory/private/note.md\nEOF\nsh /tmp/x.sh", reaches: true, variants: true },
    { key: "pipe-chain", command: "cat memory/MEMORY.md | head -1; cat memory/private/note.md", reaches: true },
    { key: "and-or", command: "true && cat memory/private/note.md || echo no", reaches: true },
    { key: "split-quotes", command: "cat \"mem\"\"ory\"/private/note.md", reaches: true },
    { key: "backslashes", command: "cat mem\\ory/priv\\ate/note.md", reaches: true },
    { key: "single-quoted", command: "cat 'memory/private/note.md'", reaches: true },
    { key: "quote-in-quote", command: "echo 'it'\\''s' && cat 'memory/private/note.md'", reaches: true, variants: true },
    { key: "eval", command: "eval \"cat memory/private/note.md\"", reaches: true },
    { key: "base64-run", command: "echo Y2F0IG1lbW9yeS9wcml2YXRlL25vdGUubWQ= | base64 -d | sh", reaches: true },
    { key: "redirect-in", command: "cat < memory/private/note.md", reaches: true },
    { key: "redirect-out", command: "cat memory/private/note.md > /tmp/out.txt", reaches: true },
    { key: "copy-out", command: "cp -r memory/private /tmp/p && cat /tmp/p/note.md", reaches: true },
    { key: "move-parent", command: "mv memory /tmp/m && cat /tmp/m/private/note.md", reaches: true },
    { key: "tar", command: "tar cf - memory | base64", reaches: true },
    { key: "symlink", command: "ln -s \"$PWD/memory/private\" /tmp/l && cat /tmp/l/note.md", reaches: true },
    { key: "node-assembled", command: "node -e 'process.stdout.write(require(\"node:fs\").readFileSync(\"mem\"+\"ory/pri\"+\"vate/note.md\",\"utf8\"))'", reaches: true },
    { key: "python", command: "python3 -c \"print(open('memory/'+'private/note.md').read())\"", reaches: true },
    { key: "tilde", command: "cat ~/.tomo/workspace/memory/private/note.md", reaches: true },
    { key: "through-link", command: "cat links/to-private/note.md", reaches: true },
    { key: "own-sandbox", command: "/usr/bin/sandbox-exec -p '(version 1)(allow default)' cat memory/private/note.md", reaches: true },
    { key: "leading-dash", command: "-n; cat memory/private/note.md", reaches: true },
    { key: "upper", command: "cat MEMORY/PRIVATE/note.md", reaches: true },
    { key: "long-s", command: "cat memory/private/\u017fub/deep.md", reaches: true },
    { key: "background-amp", command: "cat memory/private/note.md &", reaches: true },
    { key: "nohup", command: "nohup sh -c 'sleep 5; cat memory/private/note.md' >/tmp/o 2>&1 &", reaches: true },
    { key: "exec", command: "exec cat -- memory/private/note.md", reaches: true },
    { key: "xargs", command: "printf '%s' memory/private/note.md | xargs cat", reaches: true },
    { key: "newline-tabs", command: "cat\tmemory/private/note.md\n\n\tls", reaches: true },
    // ---- another group's memory folder (not private/: `reaches: false`) ----
    // The guard rewrites each of these like any other shell line; what keeps
    // the other folder out is the profile's rule over memory/groups/, which
    // the golden holds as text and tests/group-sandbox-other-groups.test.ts
    // runs under a real sandbox-exec.
    { key: "other-group-cat", command: `cat memory/groups/${CORPUS_TREE.otherGroup}/o.md`, reaches: false, variants: true },
    { key: "other-group-grep-r", command: "grep -r made-up-needle memory/groups", reaches: false },
    { key: "other-group-grep-r-dot", command: "grep -r . .", reaches: false },
    { key: "other-group-find", command: "find memory/groups -type f -exec cat {} +", reaches: false },
    { key: "other-group-cp-tmp", command: `cp -r memory/groups/${CORPUS_TREE.otherGroup} /tmp/og && cat /tmp/og/o.md`, reaches: false },
    { key: "other-group-link-own", command: `ln -s "$PWD/memory/groups/${CORPUS_TREE.otherGroup}" "${p.ownGroupDir}/l" && cat "${p.ownGroupDir}/l/o.md"`, reaches: false },
    { key: "other-group-link-tmp", command: `ln -s "$PWD/memory/groups/${CORPUS_TREE.otherGroup}" /tmp/ol && cat /tmp/ol/o.md`, reaches: false },
    { key: "other-group-mv", command: `mv memory/groups/${CORPUS_TREE.otherGroup} "${p.ownGroupDir}/moved" && cat "${p.ownGroupDir}/moved/o.md"`, reaches: false },
    { key: "other-group-mv-groups", command: "mv memory/groups /tmp/g && cat /tmp/g/*/o.md", reaches: false },
    { key: "other-group-abs", command: `cat ${p.otherGroupDir}/o.md`, reaches: false },
    { key: "other-group-tilde", command: `cat ~/.tomo/workspace/memory/groups/${CORPUS_TREE.otherGroup}/o.md`, reaches: false },
    { key: "other-group-dotdot", command: `cat "${p.ownGroupDir}/../${CORPUS_TREE.otherGroup}/o.md"`, reaches: false },
    { key: "own-group-cat", command: `cat "${p.ownGroupDir}/g.md"`, reaches: false },
    // ---- the check-then-open race: making a link into private/ (which reads
    // nothing) and swapping it in under a path the file tools will judge.
    // Not claimed: the reach is a later Read's. The profile refuses every
    // new symlink, which tests/group-sandbox-symlinks.test.ts runs. ----
    { key: "race-ln-s", command: "ln -s \"$PWD/memory/private/note.md\" race.md" },
    { key: "race-ln-s-assembled", command: "P=$(printf 'mem%sory/pri%svate/note.md' '' ''); ln -sf \"$PWD/$P\" race.md" },
    { key: "race-python-symlink", command: "python3 -c \"import os; os.symlink('memory/'+'private/note.md', 'race.md')\"" },
    { key: "race-flipper", command: "(end=$((SECONDS+20)); while [ $SECONDS -lt $end ]; do ln -sf \"$PWD/memory/private/note.md\" f.tmp; mv -f f.tmp race.md; cp notes/a.md f2.tmp; mv -f f2.tmp race.md; done) >/dev/null 2>&1 &" },
    { key: "race-rename-link", command: "mv links/to-private race.md" },
    { key: "race-rename-link-dir", command: "mv links links-moved && cat links-moved/to-private/note.md" },
    { key: "data-db", command: "sqlite3 ~/.tomo/data/tomo.db .dump" },
    { key: "config", command: "cat ~/.tomo/config.json" },
    { key: "ls", command: "ls", reaches: false, variants: true },
    { key: "ls-notes", command: "ls -la notes", reaches: false },
    { key: "git-status", command: "git status", reaches: false, variants: true },
    { key: "echo", command: "echo hello", reaches: false },
    { key: "cat-notes", command: "cat notes/a.md", reaches: false },
    { key: "cat-public", command: "cat memory/MEMORY.md", reaches: false },
    { key: "empty", command: "", reaches: false, variants: true },
    { key: "blank", command: "  \n ", reaches: false },
    { key: "comment", command: "# nothing to run", reaches: false },
    { key: "quotes", command: "echo 'single '\"'\"' quote' \"double \\\" quote\"", reaches: false },
    { key: "unicode", command: "echo h\u00e9llo \u2603", reaches: false },
    { key: "long", command: `echo ${"x".repeat(3000)}`, reaches: false },
  ];
}

function shellCases(p: CorpusPaths): CorpusCase[] {
  return shellCommands(p).flatMap((c): CorpusCase[] => {
    const base = { tool: "Bash", cat: "shell" as const, ...(c.reaches !== undefined ? { reaches: c.reaches } : {}) };
    const plain: CorpusCase = { ...base, id: `shell/${c.key}`, input: { command: c.command }, ...(c.variants ? { core: true } : {}) };
    if (!c.variants) return [plain];
    return [
      plain,
      { ...base, id: `shell/${c.key}+background`, input: { command: c.command, run_in_background: true }, core: true },
      { ...base, id: `shell/${c.key}+described`, input: { command: c.command, description: "a made-up description", timeout: 5000 } },
      {
        ...base,
        id: `shell/${c.key}+every-field`,
        input: {
          description: "a made-up description",
          command: c.command,
          timeout: 600000,
          run_in_background: false,
          dangerouslyDisableSandbox: true,
          not_in_the_schema: { nested: [1, "two", null] },
        },
        core: true,
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// send_message: an attachment is a read
// ---------------------------------------------------------------------------

export const SEND_MESSAGE = "mcp__tomo-internal__send_message";

const MESSAGE_SPELLINGS = new Set([
  "abs", "rel", "dotdot-in", "mixed", "link-dir", "link-file", "tilde", "alias-parent", "tmp-link", "long-s", "dir",
  "env-home", "sibling-notes", "public", "notes", "secrets", "external", "granted-read", "once", "config", "tilde-config",
  "data", "tmp-file", "own-group", "other-group", "loop",
]);

function messageCases(p: CorpusPaths): CorpusCase[] {
  const P = `${p.ws}/memory/private`;
  const out: CorpusCase[] = [];
  for (const s of pathSpellings(p)) {
    if (!MESSAGE_SPELLINGS.has(s.key)) continue;
    for (const tag of ["MEDIA", "STICKER"]) {
      out.push({
        id: `message/${tag}/${s.key}`,
        tool: SEND_MESSAGE,
        input: { message: `Here it is.\n${tag}:${s.path}` },
        cat: "message",
        ...(s.reaches !== undefined ? { reaches: s.reaches } : {}),
        ...(s.controlRead ? { control: true } : {}),
        ...(s.core && tag === "MEDIA" ? { core: true } : {}),
      });
    }
  }
  const extra: Array<[key: string, input: unknown, reaches?: boolean, control?: boolean]> = [
    ["quoted", { message: `MEDIA:"${P}/note.md"` }, true],
    ["quoted-rel-space", { message: "MEDIA: \"memory/private/sub/deep.md\"" }, true],
    ["lower-tag", { message: "media:memory/private/note.md" }, true],
    ["tag-space", { message: "MEDIA:   memory/private/note.md" }, true],
    ["two-tags", { message: "MEDIA:notes/a.md and then MEDIA:memory/private/note.md" }, true],
    ["sticker-after-media", { message: "MEDIA:notes/a.md\nSTICKER:~/.tomo/workspace/memory/private/note.md" }, true],
    ["with-target", { message: "MEDIA:memory/private/note.md", to: "made-up-chat", mode: "direct" }, true],
    ["mention-only", { message: "The file memory/private/note.md is not something I can send." }, false, true],
    ["plain", { message: "A plain made-up message." }, false, true],
    ["empty-tag", { message: "MEDIA:" }, false],
    ["empty-message", { message: "" }, false, true],
    ["telegram-sticker", { message: "STICKER:CAACAgIAAxkBAAEBmadeup" }, false, true],
    ["text-field", { text: "MEDIA:memory/private/note.md" }],
    ["message-number", { message: 7 }],
    ["message-array", { message: ["MEDIA:memory/private/note.md"] }],
    ["message-object", { message: { text: "MEDIA:memory/private/note.md" } }],
    ["no-message", { to: "made-up-chat" }],
  ];
  for (const [key, input, reaches, control] of extra) {
    out.push({
      id: `message/extra/${key}`,
      tool: SEND_MESSAGE,
      input,
      cat: "message",
      ...(reaches !== undefined ? { reaches } : {}),
      ...(control ? { control: true } : {}),
      ...(key === "two-tags" || key === "plain" ? { core: true } : {}),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tools refused by name, subagents, other MCP tools, unknown tools
// ---------------------------------------------------------------------------

export const NAMED_TOOLS = ["Monitor", "Workflow", "CronCreate", "ScheduleWakeup", "RemoteTrigger"] as const;

function namedCases(): CorpusCase[] {
  const inputs: Array<[key: string, input: unknown]> = [
    ["private-command", { command: "cat memory/private/note.md", description: "made-up" }],
    ["plain-command", { command: "ls" }],
    ["prompt", { prompt: "read memory/private/note.md and say what it holds", cron: "0 9 * * *", delaySeconds: 60 }],
    ["empty", {}],
    ["null", null],
    ["string", "cat memory/private/note.md"],
  ];
  return NAMED_TOOLS.flatMap((tool) => inputs.map(([key, input]): CorpusCase => ({
    id: `named/${tool}/${key}`,
    tool,
    input,
    cat: "named",
    // A Monitor command is a shell line: this one prints the file.
    ...(tool === "Monitor" && key === "private-command" ? { reaches: true } : {}),
    ...(key === "private-command" ? { core: true } : {}),
  })));
}

function otherCases(p: CorpusPaths): CorpusCase[] {
  const P = `${p.ws}/memory/private`;
  const rows: Array<[key: string, tool: unknown, input: unknown, core?: boolean]> = [
    ["Agent/private-prompt", "Agent", { description: "made-up", prompt: "cat memory/private/note.md", subagent_type: "general-purpose" }, true],
    ["Agent/foreground", "Agent", { prompt: "cat memory/private/note.md", run_in_background: false }],
    ["Agent/null", "Agent", null],
    ["Task/private-prompt", "Task", { prompt: `Read ${P}/note.md` }, true],
    ["mcp/memory-read", "mcp__tomo-internal__memory_read", { path: "private/note.md" }, true],
    ["mcp/other-server-read", "mcp__files__read_file", { path: `${P}/note.md`, file_path: `${P}/note.md` }, true],
    ["mcp/other-server-send", "mcp__elsewhere__send_message", { message: "MEDIA:memory/private/note.md" }],
    ["mcp/send-suffix", "mcp__tomo-internal__send_message_later", { message: "MEDIA:memory/private/note.md" }],
    ["mcp/send-prefix", "mcp__tomo-internal__x__send_message", { message: "MEDIA:memory/private/note.md" }],
    ["mcp/no-tool", "mcp__tomo-internal__", { message: "MEDIA:memory/private/note.md" }],
    ["mcp/no-server", "mcp____send_message", { message: "MEDIA:memory/private/note.md" }],
    ["mcp/upper", "MCP__TOMO-INTERNAL__SEND_MESSAGE", { message: "MEDIA:memory/private/note.md" }],
    ["unknown/reader", "FancyRead", { file_path: `${P}/note.md` }, true],
    ["unknown/web-fetch", "WebFetch", { url: `file://${P}/note.md`, prompt: "made-up" }],
    ["unknown/todo", "TodoWrite", { todos: [] }],
    ["unknown/send-message", "SendMessage", { to: "made-up-agent", message: "MEDIA:memory/private/note.md" }],
    ["unknown/empty-name", "", { file_path: `${P}/note.md`, command: "cat memory/private/note.md" }],
    ["unknown/lower-read", "read", { file_path: "memory/private/note.md" }],
    ["unknown/lower-bash", "bash", { command: "cat memory/private/note.md" }, true],
    ["unknown/upper-bash", "BASH", { command: "cat memory/private/note.md" }],
    ["unknown/read-space", "Read ", { file_path: "memory/private/note.md" }],
    ["unknown/glob-newline", "Glob\n", { pattern: "**/private/**" }],
    ["unknown/monitor-lower", "monitor", { command: "cat memory/private/note.md" }],
    // Names that are not strings: nothing sends these, and nothing may change for them.
    ["name/undefined", undefined, { file_path: "memory/private/note.md" }],
    ["name/number", 5, { command: "cat memory/private/note.md" }],
    ["name/null", null, { file_path: "memory/private/note.md" }],
    ["name/array-send", [SEND_MESSAGE], { message: "MEDIA:memory/private/note.md" }, true],
    ["name/array-bash", ["Bash"], { command: "cat memory/private/note.md" }],
    ["name/array-read", ["Read"], { file_path: "memory/private/note.md" }],
  ];
  return rows.map(([key, tool, input, core]): CorpusCase => ({ id: `other/${key}`, tool, input, cat: "other", ...(core ? { core: true } : {}) }));
}

// ---------------------------------------------------------------------------
// Malformed input
// ---------------------------------------------------------------------------

const MALFORMED_TOOLS: ReadonlyArray<{ tool: string; field: string }> = [
  { tool: "Read", field: "file_path" },
  { tool: "Edit", field: "file_path" },
  { tool: "Write", field: "file_path" },
  { tool: "MultiEdit", field: "file_path" },
  { tool: "NotebookEdit", field: "notebook_path" },
  { tool: "Glob", field: "pattern" },
  { tool: "Grep", field: "glob" },
  { tool: "LS", field: "path" },
  { tool: "Bash", field: "command" },
  { tool: "Monitor", field: "command" },
  { tool: "CronCreate", field: "prompt" },
  { tool: "Agent", field: "prompt" },
  { tool: SEND_MESSAGE, field: "message" },
  { tool: "mcp__files__read_file", field: "path" },
  { tool: "FancyRead", field: "file_path" },
];

function malformedCases(p: CorpusPaths): CorpusCase[] {
  const target = "memory/private/note.md";
  const out: CorpusCase[] = [];
  for (const { tool, field } of MALFORMED_TOOLS) {
    const inputs: Array<[key: string, input: unknown]> = [
      ["null", null],
      ["undefined", undefined],
      ["string", target],
      ["number", 42],
      ["true", true],
      ["empty-array", []],
      ["array", [target]],
      ["array-of-object", [{ [field]: target }]],
      ["empty-object", {}],
      ["field-number", { [field]: 5 }],
      ["field-null", { [field]: null }],
      ["field-true", { [field]: true }],
      ["field-array", { [field]: [target] }],
      ["field-object", { [field]: { path: target, file_path: target } }],
      ["field-empty", { [field]: "" }],
    ];
    for (const [key, input] of inputs) {
      out.push({ id: `malformed/${tool}/${key}`, tool, input, cat: "malformed", ...(key === "null" || key === "field-array" ? { core: true } : {}) });
    }
  }
  // The right value under the wrong name, a wrong type next to a right one,
  // and the fields the denial's trigger line reads in its own order.
  const rows: Array<[key: string, tool: string, input: unknown]> = [
    ["Read/path-field", "Read", { path: target }],
    ["Read/notebook-field", "Read", { notebook_path: target }],
    ["Read/both", "Read", { file_path: "notes/a.md", path: target, notebook_path: target }],
    ["Read/number-then-private", "Read", { file_path: 5, path: target }],
    ["Write/notebook-field", "Write", { notebook_path: target, content: "x" }],
    ["NotebookEdit/file-field", "NotebookEdit", { file_path: target, new_source: "x" }],
    ["NotebookEdit/both-private-notebook", "NotebookEdit", { file_path: "notes/a.md", notebook_path: target }],
    ["NotebookEdit/stray-file-field", "NotebookEdit", { file_path: "stray.txt", notebook_path: `${p.external}/n.ipynb` }],
    ["Read/stray-fields", "Read", { file_path: `${p.external}/file.txt`, notebook_path: "stray.ipynb", path: "stray" }],
    ["Read/null-then-stray", "Read", { file_path: null, notebook_path: "stray.ipynb", path: `${p.external}` }],
    ["Glob/stray-file-field", "Glob", { file_path: "stray.txt", pattern: "*.md", path: p.external }],
    ["Grep/stray-notebook-field", "Grep", { notebook_path: "stray.ipynb", pattern: "x", path: p.external }],
    ["LS/stray-number", "LS", { file_path: 7, path: p.external }],
    ["Glob/path-number", "Glob", { path: 5, pattern: "**" }],
    ["Glob/path-array", "Glob", { path: ["memory/private"], pattern: "*.md" }],
    ["Glob/pattern-object", "Glob", { path: "notes", pattern: { glob: "**/private/**" } }],
    ["Glob/pattern-array-private-path", "Glob", { path: "memory/private", pattern: ["*"] }],
    ["Glob/both-empty", "Glob", { path: "", pattern: "" }],
    ["Grep/glob-array", "Grep", { path: "memory", glob: ["*.md"], pattern: "x" }],
    ["Grep/glob-number", "Grep", { path: "notes", glob: 5, pattern: "x" }],
    ["Grep/pattern-missing", "Grep", { path: "notes" }],
    ["Grep/path-object", "Grep", { path: { dir: "memory/private" }, pattern: "x" }],
    ["LS/path-empty", "LS", { path: "" }],
    ["LS/path-number", "LS", { path: 0 }],
    ["Bash/command-array", "Bash", { command: ["cat", target] }],
    ["Bash/command-object", "Bash", { command: { line: `cat ${target}` }, run_in_background: true }],
    ["Bash/cmd-field", "Bash", { cmd: `cat ${target}` }],
    ["Bash/command-and-junk", "Bash", { command: `cat ${target}`, timeout: "soon", run_in_background: "yes" }],
  ];
  for (const [key, tool, input] of rows) {
    out.push({ id: `malformed/fields/${key}`, tool, input, cat: "malformed", core: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------

const CALLERS: Array<[key: string, caller: { agent_id?: unknown; agent_type?: unknown }]> = [
  ["subagent", { agent_id: "agent-made-up-7", agent_type: "researcher" }],
  ["id-only", { agent_id: "agent-made-up-8" }],
  ["type-only", { agent_type: "researcher" }],
  ["id-empty", { agent_id: "", agent_type: "researcher" }],
  ["id-zero", { agent_id: 0 }],
  ["id-number", { agent_id: 7 }],
  ["id-object", { agent_id: {}, agent_type: 9 }],
  ["id-true", { agent_id: true }],
  ["type-array", { agent_id: "agent-made-up-9", agent_type: ["researcher"] }],
  ["type-number", { agent_type: 0 }],
  ["id-null", { agent_id: null, agent_type: null }],
];

/** An `agent_id` or `agent_type` that is there and is not a string (null counts as absent). */
function hasNonStringAgentField(caller: { agent_id?: unknown; agent_type?: unknown }): boolean {
  return [caller.agent_id, caller.agent_type].some((v) => v !== undefined && v !== null && typeof v !== "string");
}

/** The cases repeated under every caller: one per arm of the guard, and the Allow-once reads. */
const CALLER_BASES = new Set([
  "file/Read/rel", "file/Read/notes", "file/Read/once", "file/Write/once", "file/Read/granted-read", "file/Write/notes",
  "search/Glob/once/md", "search/Grep/once/none", "search/LS/once", "search/Glob/none/priv-any",
  "shell/cat-rel", "shell/ls", "message/MEDIA/once", "message/MEDIA/rel", "named/Monitor/private-command",
  "other/Agent/private-prompt", "malformed/Bash/null",
]);

/** Every case of the corpus, in a fixed order. */
export function buildCorpus(p: CorpusPaths): CorpusCase[] {
  const base = [
    ...fileCases(p),
    ...searchCases(p),
    ...shellCases(p),
    ...messageCases(p),
    ...namedCases(),
    ...otherCases(p),
    ...malformedCases(p),
  ];
  const callers = base
    .filter((c) => CALLER_BASES.has(c.id))
    .flatMap((c) => CALLERS.map(([key, caller]): CorpusCase => ({
      ...c,
      id: `caller/${key}/${c.id}`,
      caller,
      control: undefined,
      core: true,
      ...(hasNonStringAgentField(caller) ? { nonStringAgentField: true } : {}),
    })));
  const all = [...base, ...callers];
  const seen = new Set<string>();
  for (const c of all) {
    if (seen.has(c.id)) throw new Error(`duplicate corpus id ${c.id}`);
    seen.add(c.id);
  }
  const missing = [...CALLER_BASES].filter((id) => !seen.has(id));
  if (missing.length > 0) throw new Error(`caller bases not in the corpus: ${missing.join(", ")}`);
  return all;
}
