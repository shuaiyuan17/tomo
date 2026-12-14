/**
 * Patch texts for the OpenCode `patch` tool, with two expectations each:
 *
 * - `paths`: what `patchPaths` (src/runtime/opencode/tool-call.ts) must give,
 *   or "refuse";
 * - `parser`: every path OpenCode's own `Patch.parse` takes from the text
 *   (each hunk's `path`, and `movePath` of an update), or "rejects" when it
 *   fails to parse. That is all the `patch` tool can touch: it resolves
 *   exactly those strings and nothing else (`core` tool/plugin/patch.ts).
 *
 * HOW `parser` WAS CHECKED. `@opencode/util` is not a dependency of tomo, so
 * the suite cannot import its parser. Each `parser` value was written by
 * reading `parse` in `@opencode/util` 2.5.1 (dist/patch.js; the same code as
 * packages/util/src/patch.ts at f0da088b of the source), and then confirmed
 * by running that function on every case: the last block of
 * tests/opencode-tool-call.test.ts does it, with 4,000 generated patches
 * besides, when `OPENCODE_PATCH_PARSER` holds the path of an installed
 * `@opencode/util/dist/patch.js`. It is skipped otherwise. Run it again when
 * the pinned OpenCode version moves.
 *
 * The rule under test is `parser ⊆ paths` whenever `paths` is not "refuse".
 */
export interface PatchCase {
  name: string;
  text: string;
  paths: string[] | "refuse";
  parser: string[] | "rejects";
}

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

export const PATCH_CORPUS: PatchCase[] = [
  {
    name: "one added file",
    text: patch("*** Add File: notes/a.md", "+hello"),
    paths: ["notes/a.md"],
    parser: ["notes/a.md"],
  },
  {
    name: "several files: add, update, delete",
    text: patch(
      "*** Add File: hello.txt", "+Hello world",
      "*** Update File: src/app.py", "@@ def greet():", "-print(\"Hi\")", "+print(\"Hello\")",
      "*** Delete File: obsolete.txt",
    ),
    paths: ["hello.txt", "src/app.py", "obsolete.txt"],
    parser: ["hello.txt", "src/app.py", "obsolete.txt"],
  },
  {
    name: "a rename: the update's file and its destination",
    text: patch("*** Update File: src/app.py", "*** Move to: src/main.py", "@@", "-a", "+b"),
    paths: ["src/app.py", "src/main.py"],
    parser: ["src/app.py", "src/main.py"],
  },
  {
    name: "a rename after End of File lines",
    text: patch("*** Update File: a.txt", "*** End of File", "*** Move to: b.txt", "@@", "-a", "+b"),
    paths: ["a.txt", "b.txt"],
    parser: ["a.txt", "b.txt"],
  },
  {
    name: "two renames and a delete of a third file",
    text: patch(
      "*** Update File: a", "*** Move to: b", "-x", "+y",
      "*** Update File: c", "*** Move to: ../outside/d", "-x", "+y",
      "*** Delete File: e",
    ),
    paths: ["a", "b", "c", "../outside/d", "e"],
    parser: ["a", "b", "c", "../outside/d", "e"],
  },
  {
    name: "CRLF line endings",
    text: patch("*** Add File: a.txt", "+one", "*** Update File: b.txt", "*** Move to: c.txt", "-x", "+y", "*** Delete File: d.txt").replaceAll("\n", "\r\n"),
    paths: ["a.txt", "b.txt", "c.txt", "d.txt"],
    parser: ["a.txt", "b.txt", "c.txt", "d.txt"],
  },
  {
    name: "paths with spaces, kept whole and trimmed at the ends only",
    text: patch("*** Add File:   my notes/to do.md  ", "+x", "*** Update File: a b/c d.txt", "*** Move to: \te f/g h.txt\t", "-x", "+y"),
    paths: ["my notes/to do.md", "a b/c d.txt", "e f/g h.txt"],
    parser: ["my notes/to do.md", "a b/c d.txt", "e f/g h.txt"],
  },
  {
    name: "absolute, home and parent paths, as spelled",
    text: patch("*** Add File: /etc/made-up", "+x", "*** Delete File: ~/made-up", "*** Update File: ../../made-up", "-x", "+y"),
    paths: ["/etc/made-up", "~/made-up", "../../made-up"],
    parser: ["/etc/made-up", "~/made-up", "../../made-up"],
  },
  {
    name: "added and removed body lines that spell headers are content",
    text: patch(
      "*** Update File: docs/patch.md",
      "@@",
      "-*** Delete File: was/in/the/text",
      "+*** Add File: is/in/the/text",
      "+*** Move to: nowhere",
      "*** Add File: docs/new.md",
      "+*** Update File: also/text",
      "+*** End Patch",
    ),
    paths: ["docs/patch.md", "docs/new.md"],
    parser: ["docs/patch.md", "docs/new.md"],
  },
  {
    name: "a context line that spells a header is judged as a file (more than the parser takes)",
    text: patch("*** Update File: docs/patch.md", "@@", " *** Add File: in/context", " *** Move to: also/context", "-x", "+y"),
    paths: ["docs/patch.md", "in/context", "also/context"],
    parser: ["docs/patch.md"],
  },
  {
    name: "an indented header inside an add ends the add: the parser takes it as a file",
    text: patch("*** Add File: a.txt", "+x", "   *** Add File: b.txt", "+y", "\t*** Delete File: c.txt"),
    paths: ["a.txt", "b.txt", "c.txt"],
    parser: ["a.txt", "b.txt", "c.txt"],
  },
  {
    name: "indented frame and headers",
    text: "\n\n   *** Begin Patch  \n  *** Add File: a.txt\n+x\n  *** End Patch  \n\n",
    paths: ["a.txt"],
    parser: ["a.txt"],
  },
  {
    name: "wrapped in a heredoc",
    text: `cat <<'EOF'\n${patch("*** Add File: a.txt", "+x", "*** Delete File: b.txt")}\nEOF`,
    paths: ["a.txt", "b.txt"],
    parser: ["a.txt", "b.txt"],
  },
  {
    name: "an Environment ID line first",
    text: patch("*** Environment ID: made-up", "*** Add File: a.txt", "+x"),
    paths: ["a.txt"],
    parser: ["a.txt"],
  },
  {
    name: "the same file in two hunks is one path",
    text: patch("*** Update File: a.txt", "-x", "+y", "*** Update File: a.txt", "-y", "+z", "*** Delete File: a.txt"),
    paths: ["a.txt"],
    parser: ["a.txt", "a.txt", "a.txt"],
  },
  {
    name: "a destination with no space after the colon (the parser rejects the patch)",
    text: patch("*** Update File: a.txt", "*** Move to:b.txt", "-x", "+y"),
    paths: ["a.txt", "b.txt"],
    parser: "rejects",
  },
  {
    name: "an add whose body is not + lines (the parser rejects the patch)",
    text: patch("*** Add File: a.txt", "no plus"),
    paths: ["a.txt"],
    parser: "rejects",
  },
  {
    name: "an unknown header after a good one (the parser rejects the patch)",
    text: patch("*** Delete File: a.txt", "*** Rename File: b.txt"),
    paths: ["a.txt"],
    parser: "rejects",
  },
  {
    name: "a destination that is empty",
    text: patch("*** Update File: a.txt", "*** Move to:   ", "-x", "+y"),
    paths: "refuse",
    parser: "rejects",
  },
  {
    name: "an empty patch",
    text: patch(),
    paths: "refuse",
    parser: [],
  },
  {
    name: "a header with no path is not a header",
    text: patch("*** Add File: ", "+x"),
    paths: "refuse",
    parser: "rejects",
  },
  { name: "the empty string", text: "", paths: "refuse", parser: "rejects" },
  { name: "garbage", text: "rm -rf / # not a patch\n*** Add File: a.txt\n+x", paths: "refuse", parser: "rejects" },
  { name: "a unified diff", text: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b", paths: "refuse", parser: "rejects" },
  { name: "no End Patch line", text: "*** Begin Patch\n*** Add File: a.txt\n+x", paths: "refuse", parser: "rejects" },
  { name: "no Begin Patch line", text: "*** Add File: a.txt\n+x\n*** End Patch", paths: "refuse", parser: "rejects" },
  { name: "only the Begin Patch line", text: "*** Begin Patch", paths: "refuse", parser: "rejects" },
];
