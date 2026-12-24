/** Which links a task's shell call counts as pull requests it opened (pull-request-refs.ts). */
import { describe, expect, it } from "vitest";
import { addOpenedPullRequests, openedPullRequests, parsePullRequestUrl, pullRequestsOf } from "../src/agent/subsessions/pull-request-refs.js";
import { OPENED_PULL_REQUESTS_KEEP, type SubsessionRecord } from "../src/agent/subsessions/types.js";

const PR = "https://github.com/acme/app/pull/12";
const MR = "https://gitlab.example.com/group/sub/app/-/merge_requests/34";
const urls = (command: string, output: unknown) => openedPullRequests(command, output).map((ref) => ref.url);

describe("a pull request's link", () => {
  it("is read into its parts", () => {
    expect(parsePullRequestUrl(PR)).toEqual({ url: PR, provider: "github", host: "github.com", project: "acme/app", number: 12 });
    expect(parsePullRequestUrl(MR)).toEqual({ url: MR, provider: "gitlab", host: "gitlab.example.com", project: "group/sub/app", number: 34 });
    expect(parsePullRequestUrl("https://GitHub.com/acme/app/pull/12")?.url).toBe(PR);
  });

  it.each([
    "http://github.com/acme/app/pull/12", "https://github.com/acme/app/pull/0", "https://github.com/acme/app/pull/12/files",
    "https://github.com/acme/app/pull/12#issuecomment-1", "https://github.com/acme/app/pull/12?x=1", "https://github.com/acme/app/pull/new/branch",
    "https://me:secret@github.com/acme/app/pull/12", "https://github.com:8443/acme/app/pull/12", "https://localhost/acme/app/pull/12",
    "https://github.com/acme/../pull/12", "https://github.com/acme/pull/12", "https://github.com/a/b/c/pull/12", "https://github.com/-x/app/pull/12",
    "https://github.com/acme/app/pull/99999999999", "https://gitlab.com/app/-/merge_requests/1", "https://github.com/acme/%2e%2e/pull/12",
    "https://evil.com\\@github.com/acme/app/pull/1", "javascript:alert(1)", "",
  ])("is refused: %s", (url) => { expect(parsePullRequestUrl(url)).toBeUndefined(); });
});

describe("more links than create commands", () => {
  const three = [12, 13, 14].map((n) => `https://github.com/acme/app/pull/${n}`);
  it.each([
    ["a shell function called three times", "p(){ git push -q -u origin $1; gh pr create --head $1 --title \"$2\" --body-file $1.md; }\np a \"One\"\np b \"Two\"\np c \"Three\""],
    ["a loop", "for b in a b c; do gh pr create --head $b --fill; done"],
    ["a file printed after it", "gh pr create -f; cat report.md"],
  ])("are all unsure, for the host's word on each: %s", (_name, command) => {
    const opened = openedPullRequests(command, three.join("\n"));
    expect(opened.map((ref) => ref.url)).toEqual(three);
    expect(opened.every((ref) => ref.unsure)).toBe(true);
  });
});

describe("a call that opened one", () => {
  const ghOutput = `Creating pull request for feat into main in acme/app\n\n${PR}\n`;
  it.each([
    ["plain", "gh pr create --title x --body y"],
    ["after a push", "git push -u origin feat && gh pr create --fill"],
    ["in a pipe", "gh pr create --fill 2>&1 | tail -1"],
    ["with a redirection first", "cd /tmp/x; gh pr create --fill > out.txt 2>&1; cat out.txt"],
    ["kept in a variable", "URL=$(gh pr create --fill) && echo \"$URL\""],
    ["in backticks", "URL=`gh pr create --fill`; echo $URL"],
    ["in a quoted substitution", "echo \"$(gh pr create --fill)\""],
    ["with the repository before the verb", "gh pr -R acme/app create --fill"],
    ["with the repository before everything", "gh --repo acme/app pr create --fill"],
    ["the alias", "gh pr new --draft"],
    ["an absolute path and variables", "GH_PROMPT_DISABLED=1 /opt/homebrew/bin/gh pr create -f"],
    ["under timeout", "timeout 60 gh pr create -f"],
    ["in a condition", "if gh pr create -f; then echo ok; fi"],
    ["over several lines", "gh pr create \\\n  --title 'a b' \\\n  --body \"c\""],
    ["with a heredoc body", "gh pr create --title t --body \"$(cat <<'EOF'\n## What\nDon't run `gh pr view`; it's (fine)\nEOF\n)\""],
    ["with an argument from a variable", "gh pr create --title \"${TITLE:-x}\" --body-file \"$BODY\""],
  ])("%s", (_name, command) => { expect(urls(command, ghOutput)).toEqual([PR]); });

  it("a merge request, as glab prints it", () => {
    expect(urls("glab mr create --fill --yes", `!34 Add a thing (feat)\n ${MR}\n`)).toEqual([MR]);
    expect(urls("glab mr new -f -y", `\u001b[32m${MR}\u001b[0m\n`)).toEqual([MR]);
  });

  it("reads the text blocks of a result, and a call that failed after it had created one", () => {
    expect(urls("gh pr create -f && npm test", [{ type: "text", text: `Exit code 1\n${PR}\n1 test failed` }])).toEqual([PR]);
  });

  it("takes a link printed in a sentence when no line is the link alone", () => {
    expect(urls("U=$(gh pr create -f); echo \"opened $U.\"", `opened ${PR}.`)).toEqual([PR]);
  });

  it("two creates, two links; one printed twice counts once", () => {
    const other = "https://github.com/acme/app/pull/13";
    expect(urls("gh pr create -f -H a; gh pr create -f -H b", `${PR}\n${other}\n`)).toEqual([PR, other]);
    expect(urls("gh pr create -f && gh pr view --json url -q .url", `${PR}\n${PR}\n`)).toEqual([PR]);
  });
});

describe("whether the link can only be the create command's", () => {
  const unsure = (command: string) => openedPullRequests(command, `${PR}\n`).map((ref) => ref.unsure === true);
  it.each([
    "gh pr create --fill", "cd /tmp/x && git add -A && git commit -m x && git push -u origin feat 2>&1 | tail -3 && gh pr create --fill 2>&1 | tail -n 1",
    "URL=$(gh pr create --fill) && echo done", "set -euo pipefail; gh pr create -f", "gh pr create --title t --body \"$(cat <<'EOF'\nhello\nEOF\n)\"", "gh pr create -f < /dev/null | grep https | tee out.txt",
    "cat > body.md <<'EOF'\nhello\nEOF\ngh pr create --body-file body.md", "if gh pr create -f; then echo ok; fi",
  ])("sure: %s", (command) => { expect(unsure(command)).toEqual([false]); });
  // The create command may have failed, or never have run.
  it.each([
    "gh pr view --json url -q .url || gh pr create --fill", "gh pr create --fill; gh pr list --json url -q '.[].url'",
    "U=$(gh pr list -q x); if [ -z \"$U\" ]; then gh pr create -f; else echo $U; fi", "false && gh pr create -f; cat report.md", "false && gh pr create -f; cat < report.md",
    "gh pr create -f; tail -1 report.md", "gh pr create -f; grep http report.md", "gh pr create -f; grep -r http", "gh pr create -f && npm test", "gh pr create -f; git log -1",
    "mk() { gh pr create; }; cat report.md", "cmd=(gh pr create --fill); cat report.md", "gh pr create -f; $SHOW",
    "false && gh pr create -f; echo \"$PR_URL\"", "false && gh pr create; set", "false && gh pr create; cat <<EOF\n$PR_URL\nEOF", "gh pr create; git commit -m \"$MSG\"", "gh pr create; printf 'https:\\057'", "gh pr create; export -p", "gh pr create -f; printf '%s' \"$(show)\"",
  ])("unsure: %s", (command) => { expect(unsure(command)).toEqual([true]); });
  it("unsure: a push to GitLab, which names the branch's merge request", () => {
    expect(openedPullRequests("git push; glab mr create -f", `${MR}\n`)).toMatchObject([{ url: MR, unsure: true }]);
  });
});

describe("a call that opened none", () => {
  it.each<[string, string, string]>([
    ["another gh command", "gh pr view 12 --json url -q .url", PR],
    ["a list", "gh pr list --json url -q '.[].url'", PR],
    ["a file that is read", "cat report.md", PR],
    ["the words in a string", "echo 'gh pr create' && cat report.md", PR],
    ["the words in double quotes", "git commit -m \"run gh pr create; gh pr create\" && cat report.md", PR],
    ["the words in a comment", "cat report.md # gh pr create", PR],
    ["the words in a heredoc", "cat > notes.md <<EOF\ngh pr create --fill\nEOF\ncat report.md", PR],
    ["the words in a tab-indented heredoc", "cat <<-'E' && cat report.md\n\tgh pr create\n\tE", PR],
    ["a search for it", "grep -rn gh pr create docs", PR],
    ["a file named by a redirection", "cat report.md > gh pr create", PR],
    ["an issue", "gh issue create -t x", PR],
    ["a command in a variable", "$TOOL pr create", PR],
    ["in the browser", "gh pr create --web", PR],
    ["in the browser, short", "gh pr create -fw", PR],
    ["a dry run", "gh pr create --dry-run -f", PR],
    ["its help", "gh pr create --help", PR],
    ["the branch had one already", "gh pr create -f", `a pull request for branch "feat" into branch "main" already exists:\n${PR}\n`],
    ["the branch had one already, and it was asked for after", "gh pr create -f || gh pr view --json url -q .url", `a pull request for branch "feat" into branch "main" already exists:\n\n${PR}\n${PR}\n`],
    ["no link printed", "gh pr create -f", "pull request create failed: GraphQL: No commits between main and feat"],
    ["the page to open one", "gh pr create -f", "https://github.com/acme/app/pull/new/feat"],
    ["a link the command itself wrote", `gh pr create --title t --body "Follows ${PR}" || echo ${PR}`, PR],
    ["a merge request from gh", "gh pr create -f", MR],
    ["a pull request from glab", "glab mr create -f", PR],
    ["sent to the background", "gh pr create -f", "Command running in background with ID: b1. Output is being written to: /tmp/b1.output"],
  ])("%s", (_name, command, output) => { expect(urls(command, output)).toEqual([]); });

  it("a broken command or an odd result breaks nothing", () => {
    for (const command of ["gh pr create \"", "gh pr create $(", "gh pr create ${", "gh pr create `", "gh pr create <<", "$'gh pr create", `gh pr create ${"$(".repeat(5000)}`, "gh pr create \\"]) {
      expect(() => openedPullRequests(command, PR)).not.toThrow();
    }
    for (const output of [undefined, null, 3, {}, [null, { text: 3 }]]) expect(openedPullRequests("gh pr create", output)).toEqual([]);
  });
});

describe("how the shell line is read", () => {
  const ghOutput = `Creating pull request\n\n${PR}\n`;
  const sure = [{ url: PR }];
  const unsure = [{ url: PR, unsure: true }];
  /** Twenty `$(` deep: the reader goes no deeper. */
  const deep = (inner: string) => "$(".repeat(20) + inner + ")".repeat(20);
  it.each<[string, string, Array<{ url: string; unsure?: boolean }>]>([
    ["an unclosed single quote runs to the end", "gh pr create --title 'unfinished", sure],
    ["an unclosed single quote hides what follows", "echo 'x; gh pr create -f", []],
    ["an escaped quote inside $'…'", "gh pr create --title $'a\\'b' -f", sure],
    ["an escaped quote does not close $'…'", "echo $'it\\'s; gh pr create -f'", []],
    ["an unclosed $'…' hides what follows", "echo $'unfinished; gh pr create -f", []],
    ["an escaped quote does not close \"…\"", "echo \"say \\\"hi; gh pr create -f\\\"\"", []],
    ["an unclosed \"…\" hides what follows", "echo \"unfinished; gh pr create -f", []],
    ["a backslash ending the line inside $'…'", "gh pr create -f $'a\\", sure],
    ["a backslash ending the line inside \"…\"", "gh pr create -f \"a\\", sure],
    ["backticks inside double quotes", "echo \"`gh pr create -f`\"", unsure],
    ["a backtick in double quotes inside backticks is a character", "U=`gh pr create -f \"x`y\"`", sure],
    ["a process substitution that reads", "diff <(gh pr create -f) x", unsure],
    ["a process substitution that writes", "tee >(gh pr create -f)", unsure],
    ["&> is a redirection, not a substitution", "gh pr create -f &>(cat)", sure],
    ["output sent to a file then read", "gh pr create -f 2>&1 >log; cat log", unsure],
    ["twenty substitutions deep", deep("gh pr create -f"), unsure],
    ["backticks in quotes past the depth", deep("echo \"`gh pr create -f`\""), []],
    ["a process substitution past the depth", deep("cat <(gh pr create -f)"), unsure],
    ["a substitution inside ${…} is not read", "echo ${X:-$(gh pr create -f)}", []],
    ["a tab-indented heredoc with an expansion", "gh pr create -f <<-EOF\n\tbody $X\n\tEOF\ncat", sure],
    ["a heredoc with an expansion read by another command", "cat <<EOF\n$X\nEOF\ngh pr create -f", unsure],
    ["a plain heredoc", "gh pr create -f << EOF\nbody\nEOF", sure],
    ["a comment after the command", "gh pr create -f # comment https://x\n", sure],
    ["a line joined by a backslash", "a\\\nb; gh pr create -f", unsure],
    ["a here-string", "gh pr create -f <<<word", sure],
  ])("%s", (_name, command, expected) => {
    expect(openedPullRequests(command, ghOutput).map((ref) => ({ url: ref.url, ...(ref.unsure ? { unsure: true } : {}) }))).toEqual(expected);
  });
});

describe("on the record", () => {
  const record = (extra: Partial<SubsessionRecord> = {}) => ({ ...extra }) as SubsessionRecord;
  const ref = (n: number) => parsePullRequestUrl(`https://github.com/acme/app/pull/${n}`)!;

  it("each is kept once, the newest at most", () => {
    const r = record();
    addOpenedPullRequests(r, [ref(1)], 100);
    addOpenedPullRequests(r, [parsePullRequestUrl("https://github.com/Acme/App/pull/1")!], 200);
    expect(r.openedPullRequests).toEqual([{ url: ref(1).url, at: 100 }]);
    for (let n = 2; n <= OPENED_PULL_REQUESTS_KEEP + 3; n++) addOpenedPullRequests(r, [ref(n)], n);
    expect(r.openedPullRequests).toHaveLength(OPENED_PULL_REQUESTS_KEEP);
    expect(pullRequestsOf(r).at(-1)?.number).toBe(OPENED_PULL_REQUESTS_KEEP + 3);
  });

  it("a sure one takes an unsure one's place, never the other way round", () => {
    const r = record();
    addOpenedPullRequests(r, [{ ...ref(1), unsure: true }], 100);
    expect(pullRequestsOf(r)).toEqual([{ ...ref(1), at: 100, unsure: true }]);
    addOpenedPullRequests(r, [ref(1)], 200);
    addOpenedPullRequests(r, [{ ...ref(1), unsure: true }], 300);
    expect(r.openedPullRequests).toEqual([{ url: ref(1).url, at: 200 }]);
  });

  it("a cloud task's own come from its repository, with no time to check", () => {
    const remote = { budgetCents: 0, repo: { pullRequests: [{ number: 1, url: ref(1).url, head: "h", base: "main" }, { number: 2, url: "http://nope/", head: "h", base: "main" }] } } as SubsessionRecord["remote"];
    expect(pullRequestsOf(record({ remote }))).toEqual([ref(1)]);
  });
});
