/** Ways Markdown can put an import before the CLI (it reads the rendered text): each must give `x.md`.
 * tests/cli-probe-loads.test.ts puts them to the real CLI. */
export const IMPORT_WRAPPERS = [
  "@x.md", "see @x.md here", "**@x.md**", "_@x.md_", "*@x.md*", "~~@x.md~~", ">@x.md", ">>@x.md", "> >@x.md", "line<br>@x.md",
  "[@x.md](http://x)", "[t](@x.md)", "(@x.md)", "\"@x.md\"", "'@x.md'", "`@x.md`", "- @x.md", "1. @x.md", "| @x.md |", "# @x.md",
  "text@x.md", "@x.md,", "@x.md.", "@x.md:", "@x.md;", "<@x.md>", "{@x.md}", "@x.md#part", "\\@x.md", "a@b@x.md", "@x.md!", "@x.md?",
  // The CLI cuts a token at its first backslash.
  "line @x.md\\\nnext line", "\\*@x.md\\*", "| @x.md\\| |", "| @x.md\\|y.md |", "_@x.md\\__", "@x.md\\#y.md", "@x.md\\",
];
