/** Ways Markdown can put an import before the CLI (it reads the rendered text): each must give `x.md`.
 * tests/cli-probe-loads.test.ts puts them to the real CLI. */
export const IMPORT_WRAPPERS = [
  "@x.md", "see @x.md here", "**@x.md**", "_@x.md_", "*@x.md*", "~~@x.md~~", ">@x.md", ">>@x.md", "> >@x.md", "line<br>@x.md",
  "[@x.md](http://x)", "[t](@x.md)", "(@x.md)", "\"@x.md\"", "'@x.md'", "`@x.md`", "- @x.md", "1. @x.md", "| @x.md |", "# @x.md",
  "@x.md,", "@x.md.", "@x.md:", "@x.md;", "<@x.md>", "{@x.md}", "@x.md#part", "\\@x.md", "a@b@x.md", "@x.md!", "@x.md?",
  // The CLI cuts a token at its first backslash.
  "line @x.md\\\nnext line", "\\*@x.md\\*", "| @x.md\\| |", "| @x.md\\|y.md |", "_@x.md\\__", "@x.md\\#y.md", "@x.md\\",
];

/** An `@` inside a word (an address, a version, a remote): the CLI imports none of these, and importTokens leaves them out. */
export const INSIDE_A_WORD = [
  "text@x.md", "first.last@x.md", "a+b@x.md", "v1@x.md", "**dev@x.md**", "a*b*c@x.md", "(dev@x.md)", "<dev@x.md>", "mailto:dev@x.md", "http://a.com@x.md", "http://a.com/b@x.md", "www.a.com@x.md",
  "a<br>b@x.md", "| dev@x.md |\n|---|\n| q@x.md |", "# dev@x.md", "- [x] dev@x.md", "[dev@x.md](http://q)", "`q`dev@x.md", "_a_dev@x.md", "\\*dev@x.md", "<http://a.com>dev@x.md", "<!-- c -->dev@x.md", "<div>dev@x.md</div>",
  "one two\ndev@x.md", "foo  \ndev@x.md", "&copy@x.md",
];
