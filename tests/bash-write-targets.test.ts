import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProfile } from "../src/config/agent-profiles.js";
import {
  HARMLESS_REDIRECT_TARGET,
  argumentWords,
  commandSegments,
  commandWordIndex,
  expandTilde,
  isAbsoluteish,
  isCutOf,
  landsIn,
  landsInWriteRoot,
  pathQualifiedVerbIndex,
  pathishTokens,
  redirectTargets,
  segmentCwd,
  segmentSpans,
  segmentWords,
  shellWords,
  writeTargets,
  writeVerbIn,
} from "../src/agent/bash-write-targets.js";

// Direct tests for the pure functions that decide where a Bash command writes.
// The guards built on them (tests/permissions.test.ts and the store guards)
// cover the decisions end to end; these pin each function's own contract, so a
// change to one of them goes red here even when no guard scenario happens to
// pass through the changed branch.
//
// Two kinds of input, kept apart:
//  - the parsing functions take a command and a cwd and never touch the disk,
//    so they run against a made-up cwd (`/ws`);
//  - the containment functions (`landsIn`, `landsInWriteRoot`) follow symlinks,
//    so they run against a real tree built in a temp directory.

/** A cwd that exists nowhere: the parsing functions only resolve against it. */
const CWD = "/ws";

/** The paths `writeTargets` reports for a command, called the way the guard
 *  calls it: verb and redirections derived from the same command. */
function targetPaths(cmd: string, cwd = CWD): string[] {
  return writeTargets(cmd, writeVerbIn(cmd), redirectTargets(cmd), cwd).map((target) => target.path);
}

describe("writeVerbIn", () => {
  it.each([
    "rm", "rmdir", "mv", "cp", "tee", "dd", "chmod", "chown", "ln", "mkdir",
    "touch", "truncate", "install", "brew", "launchctl", "unlink", "shred",
    "ditto", "chflags", "wget",
  ])("reports the single-token write command `%s`", (verb) => {
    expect(writeVerbIn(`${verb} some-argument`)).toBe(verb);
  });

  it.each([
    ["git push origin main", "git push"],
    ["git commit -m message", "git commit"],
    ["git checkout main", "git checkout"],
    ["git reset HEAD~1", "git reset"],
    ["git rebase main", "git rebase"],
    ["git stash", "git stash"],
    ["git clean -n", "git clean"],
    ["git merge feature", "git merge"],
    ["git apply fix.patch", "git apply"],
    ["git worktree remove old", "git worktree remove"],
    ["git worktree prune", "git worktree prune"],
    ["git config --global user.name someone", "git config --global"],
    ["git config --system core.editor vi", "git config --system"],
    ["npm publish", "npm publish"],
    ["npm ci", "npm ci"],
    ["defaults write com.example.app key value", "defaults write"],
    ["simctl delete unavailable", "simctl delete"],
    ["simctl erase all", "simctl erase"],
    ["simctl shutdown booted", "simctl shutdown"],
    ["simctl boot device", "simctl boot"],
    ["xcodebuild clean -scheme App", "xcodebuild clean"],
    ["swift package reset", "swift package reset"],
    ["swift package clean", "swift package clean"],
    ["find build -name stale -delete", "find -delete"],
    ["sed -i s/a/b/ notes.txt", "sed -i"],
    ["perl -i -pe s/a/b/ notes.txt", "perl -i"],
    ["rsync -a --delete src/ dst/", "rsync --delete"],
    ["curl -o out.bin https://example.com/f", "curl -o"],
    ["gh pr merge 12", "gh pr merge"],
    ["gh pr close 12", "gh pr close"],
    ["xattr -w key value file.txt", "xattr -w"],
    ["xattr -d key file.txt", "xattr -d"],
  ])("reports `%s` as `%s`", (cmd, label) => {
    expect(writeVerbIn(cmd)).toBe(label);
  });

  it.each([
    ["sed -i.bak s/a/b/ notes.txt", "sed -i"],
    ["sed -i'' s/a/b/ notes.txt", "sed -i"],
    ["perl -i.orig -pe s/a/b/ notes.txt", "perl -i"],
    ["rsync -a --delete-after src/ dst/", "rsync --delete"],
    ["curl -O https://example.com/f", "curl -o"],
    ["curl -sSLo out.bin https://example.com/f", "curl -o"],
    ["curl -sSLO https://example.com/f", "curl -o"],
    ["curl --output out.bin https://example.com/f", "curl -o"],
  ])("recognises the flag spelling in `%s`", (cmd, label) => {
    expect(writeVerbIn(cmd)).toBe(label);
  });

  it.each([
    ["git -C /repo push", "git push"],
    ["git --no-pager -C /repo commit -m message", "git commit"],
    ["xcrun simctl erase all", "simctl erase"],
    ["curl -sSL --retry 3 -o out.bin https://example.com/f", "curl -o"],
    ["find . -type f -name stale -delete", "find -delete"],
  ])("does not need the rule's tokens to be adjacent: `%s`", (cmd, label) => {
    expect(writeVerbIn(cmd)).toBe(label);
  });

  it.each([
    ["echo x | tee /etc/hosts", "tee"],
    ["ls && rm -rf build", "rm"],
    ["echo done;rm notes.txt", "rm"],
    ["echo $(rm notes.txt)", "rm"],
    ["true || (mkdir out)", "mkdir"],
    ["cat a.txt>b.txt; touch c.txt", "touch"],
  ])("finds the verb wherever it sits in the line: `%s`", (cmd, verb) => {
    expect(writeVerbIn(cmd)).toBe(verb);
  });

  it.each([
    ["\"rm\" -rf build", "rm"],
    ["'rm' -rf build", "rm"],
    ["r\\m -rf build", "rm"],
    ["\\rm -rf build", "rm"],
    ["git \"push\" origin", "git push"],
  ])("sees through quoting of the verb itself: `%s`", (cmd, verb) => {
    expect(writeVerbIn(cmd)).toBe(verb);
  });

  it.each([
    "ls -la",
    "cat /etc/hosts",
    "git status",
    "git log --oneline",
    "git diff main...HEAD",
    "git worktree list",
    "git -C /repo worktree list",
    "git config user.name",
    "gh pr view 12",
    "gh pr list",
    "sed -n 1,5p notes.txt",
    "perl -ne print notes.txt",
    "curl -sSL https://example.com/f",
    "find . -name stale",
    "xattr -l file.txt",
    "defaults read com.example.app",
    "simctl list",
    "swift package describe",
    "xcodebuild -list",
    "",
  ])("reports nothing for the read `%s`", (cmd) => {
    expect(writeVerbIn(cmd)).toBeNull();
  });

  it("does not count a signal as a write: kill, killall and pkill stay usable", () => {
    expect(writeVerbIn("kill -9 1234")).toBeNull();
    expect(writeVerbIn("killall Simulator")).toBeNull();
    expect(writeVerbIn("pkill -f simulator")).toBeNull();
  });

  it("matches whole tokens only, so a longer word containing a verb is not one", () => {
    expect(writeVerbIn("cat cp.txt")).toBeNull();
    expect(writeVerbIn("echo farm")).toBeNull();
    expect(writeVerbIn("ls rmdirs")).toBeNull();
    // `merge-base` is not `merge`: the command a reviewer lives on stays a read.
    expect(writeVerbIn("git log $(git merge-base main HEAD)")).toBeNull();
    expect(writeVerbIn("git log --grep=merge")).toBeNull();
  });

  it("errs toward a write when a read merely names a verb as a separate word", () => {
    expect(writeVerbIn("grep rm notes.txt")).toBe("rm");
    expect(writeVerbIn("git log --grep merge")).toBe("git merge");
  });

  it("reports a single-token verb ahead of a multi-token rule on the same line", () => {
    expect(writeVerbIn("git push && rm -rf build")).toBe("rm");
  });

  it("reports the earliest single-token verb when a line names several", () => {
    expect(writeVerbIn("mv a b; rm c")).toBe("mv");
    expect(writeVerbIn("rm c; mv a b")).toBe("rm");
  });
});

describe("commandSegments", () => {
  it.each([
    ["ls ; pwd", ["ls", "pwd"]],
    ["ls | wc -l", ["ls", "wc -l"]],
    ["ls && pwd", ["ls", "pwd"]],
    ["ls || pwd", ["ls", "pwd"]],
    ["ls\npwd", ["ls", "pwd"]],
    ["ls;pwd|wc&&date||true", ["ls", "pwd", "wc", "date", "true"]],
    ["make build && make test || echo failed; date | tee log\nwhoami", ["make build", "make test", "echo failed", "date", "tee log", "whoami"]],
  ])("splits %j at its separators", (cmd, segments) => {
    expect(commandSegments(cmd)).toEqual(segments);
  });

  it("returns a command with no separator as its one segment", () => {
    expect(commandSegments("git -C /repo status --short")).toEqual(["git -C /repo status --short"]);
  });

  it("trims each segment and drops the empty ones", () => {
    expect(commandSegments("  ls  ;;  pwd ;\n\n")).toEqual(["ls", "pwd"]);
    expect(commandSegments("")).toEqual([]);
    expect(commandSegments(" \n ; ")).toEqual([]);
  });

  it.each([
    "echo 'a; b'",
    "echo 'a | b'",
    "echo 'a && b'",
    "echo 'a || b'",
    "git commit -m \"fix: a | b && c; d\"",
  ])("does not split at a separator inside quotes: %s", (cmd) => {
    expect(commandSegments(cmd)).toHaveLength(1);
  });

  it("still splits at the separators outside a quoted run", () => {
    const segments = commandSegments("echo 'a; b' && rm -rf build | cat \"x || y\"");
    expect(segments).toHaveLength(3);
    expect(segments[1]).toBe("rm -rf build");
  });
});

describe("segmentCwd", () => {
  it("is the process cwd when nothing repoints the segment", () => {
    expect(segmentCwd(["git", "commit", "-m", "message"], CWD)).toBe(CWD);
    expect(segmentCwd(["rm", "-rf", "build"], CWD)).toBe(CWD);
    expect(segmentCwd([], CWD)).toBe(CWD);
  });

  it("follows `git -C <dir>`", () => {
    expect(segmentCwd(["git", "-C", "/tmp/wt", "commit"], CWD)).toBe("/tmp/wt");
  });

  it("follows `--work-tree=<dir>`", () => {
    expect(segmentCwd(["git", "--work-tree=/tmp/wt", "checkout", "."], CWD)).toBe("/tmp/wt");
  });

  it("expands a home-relative `-C` directory the way the shell would", () => {
    expect(segmentCwd(["git", "-C", "~/wt", "commit"], CWD)).toBe(join(homedir(), "wt"));
    expect(segmentCwd(["git", "-C", "~", "commit"], CWD)).toBe(homedir());
  });

  it("keeps the process cwd when `-C` is the last token", () => {
    expect(segmentCwd(["git", "-C"], CWD)).toBe(CWD);
  });
});

describe("HARMLESS_REDIRECT_TARGET", () => {
  it.each(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/fd/3", "/dev/fd/12"])(
    "treats the sink %s as harmless",
    (target) => {
      expect(HARMLESS_REDIRECT_TARGET.test(target)).toBe(true);
    },
  );

  it.each([
    "/dev/disk0",
    "/dev/rdisk1",
    "/dev/",
    "/dev",
    "/dev/nullx",
    "/dev/null/../../etc/hosts",
    "/dev/fd/",
    "/dev/fd/x",
    "/dev/fd/3/extra",
    "/dev/tty.usbserial",
    "/tmp/dev/null",
    "dev/null",
    "/DEV/NULL",
    "/etc/hosts",
    "",
  ])("does not wave through %j", (target) => {
    expect(HARMLESS_REDIRECT_TARGET.test(target)).toBe(false);
  });

  it("answers the same on repeated use", () => {
    // A `g` or `y` flag would make `.test` stateful and every second call wrong.
    expect(HARMLESS_REDIRECT_TARGET.test("/dev/null")).toBe(true);
    expect(HARMLESS_REDIRECT_TARGET.test("/dev/null")).toBe(true);
  });
});

describe("redirectTargets", () => {
  it.each([
    ["echo hi > /tmp/out", ["/tmp/out"]],
    ["echo hi >> /tmp/out", ["/tmp/out"]],
    ["echo hi >/tmp/out", ["/tmp/out"]],
    ["echo hi >>/tmp/out", ["/tmp/out"]],
    ["make 2> err.log", ["err.log"]],
    ["make 2>> err.log", ["err.log"]],
    ["make 2>err.log", ["err.log"]],
    ["echo hi >| /tmp/out", ["/tmp/out"]],
    ["echo hi >|/tmp/out", ["/tmp/out"]],
    ["make &> /tmp/all.log", ["/tmp/all.log"]],
    ["echo hi > ~/notes.txt", ["~/notes.txt"]],
    ["echo hi > outlog", ["outlog"]],
    ["echo hi > $OUT", ["$OUT"]],
    ["echo hi > ../up.txt", ["../up.txt"]],
  ])("finds the target of `%s`", (cmd, targets) => {
    expect(redirectTargets(cmd)).toEqual(targets);
  });

  it("finds every redirection on the line, in order", () => {
    expect(redirectTargets("make > out.log 2> err.log")).toEqual(["out.log", "err.log"]);
    expect(redirectTargets("echo a > /tmp/a; echo b >> /tmp/b && echo c > c.txt")).toEqual(["/tmp/a", "/tmp/b", "c.txt"]);
  });

  it("strips the quotes around a quoted target", () => {
    expect(redirectTargets("echo hi > \"/tmp/out\"")).toEqual(["/tmp/out"]);
    expect(redirectTargets("echo hi > '/tmp/out'")).toEqual(["/tmp/out"]);
  });

  it("stops the target at the next shell operator", () => {
    expect(redirectTargets("echo hi > /tmp/out;ls")).toEqual(["/tmp/out"]);
    expect(redirectTargets("echo hi > /tmp/out|cat")).toEqual(["/tmp/out"]);
    expect(redirectTargets("(echo hi > /tmp/out)")).toEqual(["/tmp/out"]);
    expect(redirectTargets("echo hi > /tmp/out&")).toEqual(["/tmp/out"]);
  });

  it("reports sinks too: filtering the harmless ones is the caller's decision", () => {
    expect(redirectTargets("make > /dev/null 2>&1")).toEqual(["/dev/null"]);
  });

  it.each([
    "echo 'a > b'",
    "echo \"a >> b\"",
    "awk '$1 > 5' data.txt",
    "git commit -m \"a -> b\"",
  ])("reads a `>` inside quotes as data, not a redirection: %s", (cmd) => {
    expect(redirectTargets(cmd)).toEqual([]);
  });

  it("yields nothing for a file-descriptor duplication", () => {
    expect(redirectTargets("make 2>&1")).toEqual([]);
    expect(redirectTargets("make 2>&1 | tee")).toEqual([]);
    expect(redirectTargets("echo oops >&2")).toEqual([]);
  });

  it("does not read a comparison inside an arithmetic expansion as a filename", () => {
    expect(redirectTargets("echo $((count > 5))")).toEqual([]);
  });

  it("yields nothing for input redirection or a command with none", () => {
    expect(redirectTargets("wc -l < /tmp/in")).toEqual([]);
    expect(redirectTargets("ls -la /tmp")).toEqual([]);
    expect(redirectTargets("")).toEqual([]);
  });
});

describe("isAbsoluteish", () => {
  it.each(["/", "/tmp/x", "~", "~/notes", "~/"])("%s has a knowable destination", (token) => {
    expect(isAbsoluteish(token)).toBe(true);
  });

  it.each(["", "x", "notes.md", "./x", "../x", "a/b", "a/~/b", "-C", "*", "."])(
    "%j is relative, so its destination depends on a cwd",
    (token) => {
      expect(isAbsoluteish(token)).toBe(false);
    },
  );
});

describe("pathishTokens", () => {
  it("keeps the tokens that name a path and drops bare words and flags", () => {
    expect(pathishTokens("cat -n ~/.ssh/config notes.md src/a.ts /etc/hosts")).toEqual([
      "~/.ssh/config",
      "src/a.ts",
      "/etc/hosts",
    ]);
  });

  it("leaves out a bare word: with no separator it is not known to be a path", () => {
    expect(pathishTokens("ls -la memory")).toEqual([]);
    expect(pathishTokens("echo hello world")).toEqual([]);
    expect(pathishTokens("")).toEqual([]);
  });

  it.each([
    ["cat ./notes.md", "./notes.md"],
    ["cat ../notes.md", "../notes.md"],
    ["cat sub/dir/notes.md", "sub/dir/notes.md"],
    ["cat ~", "~"],
  ])("includes the relative or home spelling in `%s`", (cmd, token) => {
    expect(pathishTokens(cmd)).toEqual([token]);
  });

  it("strips quoting and backslashes, so the token is the word the shell builds", () => {
    expect(pathishTokens("cat \"/etc/hosts\" '/etc/passwd'")).toEqual(["/etc/hosts", "/etc/passwd"]);
    expect(pathishTokens("cat mem\\ory/notes.md")).toEqual(["memory/notes.md"]);
  });

  it("splits at shell operators, so a path glued to one is still seen", () => {
    expect(pathishTokens("cat</etc/hosts")).toEqual(["/etc/hosts"]);
    expect(pathishTokens("ls;cat /etc/hosts|wc")).toEqual(["/etc/hosts"]);
    expect(pathishTokens("echo $(cat /etc/hosts)")).toEqual(["/etc/hosts"]);
  });

  it("looks at the value of a `--flag=value` word", () => {
    expect(pathishTokens("tar -xf a.tar --directory=/etc/secrets")).toEqual(["/etc/secrets"]);
    expect(pathishTokens("grep --file=patterns/list.txt x")).toEqual(["patterns/list.txt"]);
  });

  it("looks at the value of a `NAME=value` assignment", () => {
    expect(pathishTokens("OUT=/etc/secrets make")).toContain("/etc/secrets");
  });
});

describe("expandTilde", () => {
  it("expands a bare `~` to the home directory", () => {
    expect(expandTilde("~")).toBe(homedir());
  });

  it("expands a leading `~/`", () => {
    expect(expandTilde("~/.ssh/config")).toBe(join(homedir(), ".ssh", "config"));
    expect(expandTilde("~/a")).toBe(join(homedir(), "a"));
    expect(expandTilde("~/")).toBe(homedir());
  });

  // Not through `path.join`: a `..` is the kernel's to resolve, after any
  // symlink before it has been followed.
  it("keeps the rest as spelled, `..` included", () => {
    expect(expandTilde("~/link/../secret.png")).toBe(`${homedir()}/link/../secret.png`);
    expect(expandTilde("~/a//b/./c")).toBe(`${homedir()}/a//b/./c`);
  });

  it.each(["/etc/hosts", "notes.md", "a/~/b", "a~", "./~", "~user/x", "~user", ""])(
    "leaves %j alone",
    (p) => {
      expect(expandTilde(p)).toBe(p);
    },
  );
});

describe("writeTargets", () => {
  describe("redirections", () => {
    it("reports each redirection target, with the phrasing its denial uses", () => {
      expect(writeTargets("echo hi > /tmp/out", null, ["/tmp/out"], CWD)).toEqual([
        { path: "/tmp/out", why: "the redirection target is" },
      ]);
    });

    it("drops the harmless sinks, so `> /dev/null` is never a write target", () => {
      expect(writeTargets("make > /dev/null 2> /dev/stderr", null, ["/dev/null", "/dev/stderr"], CWD)).toEqual([]);
      expect(targetPaths("make > /dev/null")).toEqual([]);
    });

    it("keeps a real target next to a harmless one", () => {
      expect(targetPaths("make > /dev/null 2> /tmp/err.log")).toEqual(["/tmp/err.log"]);
    });

    it("keeps a /dev target that is not one of the sinks", () => {
      expect(targetPaths("cat image.bin > /dev/disk0")).toEqual(["/dev/disk0"]);
    });

    it("reports nothing for a read with no redirection", () => {
      expect(writeTargets("cat /etc/hosts", null, [], CWD)).toEqual([]);
      expect(targetPaths("git -C /repo log --oneline")).toEqual([]);
    });

    it("judges only the redirections when the command names no write verb", () => {
      // `/etc/hosts` is read here; the one thing written is the redirection.
      expect(targetPaths("cat /etc/hosts > copy.txt")).toEqual(["copy.txt"]);
    });
  });

  describe("path tokens of a write verb", () => {
    it("passes an absolute token through as written", () => {
      expect(targetPaths("rm -rf /tmp/scratch")).toContain("/tmp/scratch");
    });

    it("passes a home-relative token through unexpanded, for the containment check to expand", () => {
      expect(targetPaths("rm -rf ~/old")).toContain("~/old");
    });

    it("resolves a relative token with a slash against the cwd", () => {
      expect(targetPaths("rm -rf build/Old")).toContain("/ws/build/Old");
      expect(targetPaths("rm -rf ./memory")).toContain("/ws/memory");
      expect(targetPaths("rm -rf ../sibling/x")).toContain("/sibling/x");
    });

    it("resolves against the cwd it is given, not a fixed one", () => {
      expect(targetPaths("rm -rf memory", "/elsewhere/ws")).toContain("/elsewhere/ws/memory");
    });

    it.each([
      ["rm -rf memory", "/ws/memory"],
      ["rmdir memory", "/ws/memory"],
      ["mv memory gone", "/ws/memory"],
      ["cp other memory", "/ws/memory"],
      ["touch memory", "/ws/memory"],
      ["chmod 000 memory", "/ws/memory"],
      ["ln -s elsewhere memory", "/ws/memory"],
      ["echo x | tee memory", "/ws/memory"],
      ["git checkout memory", "/ws/memory"],
      ["git apply memory", "/ws/memory"],
      ["sed -i s/a/b/ memory", "/ws/memory"],
      ["find memory -delete", "/ws/memory"],
      ["rsync -a --delete empty memory", "/ws/memory"],
      ["curl -o memory https://example.com/f", "/ws/memory"],
    ])("resolves the bare argument of `%s` as a path", (cmd, path) => {
      expect(targetPaths(cmd)).toContain(path);
    });

    it.each([
      "git commit -m memory",
      "git push origin memory",
      "git stash push -m memory",
      "git merge memory",
      "git rebase memory",
      "npm publish memory",
      "gh pr merge memory",
      "brew upgrade memory",
    ])("does not read the bare argument of `%s` as a path", (cmd) => {
      expect(targetPaths(cmd)).not.toContain("/ws/memory");
    });

    it("still resolves a token with a slash for a verb whose bare arguments are not paths", () => {
      expect(targetPaths("git commit -m message memory/notes.md")).toEqual(["/ws/memory/notes.md"]);
      expect(targetPaths("git stash push /tmp/wt/file.txt")).toEqual(["/tmp/wt/file.txt"]);
    });

    it("judges the value of a `--flag=value` word", () => {
      expect(targetPaths("cp notes.md --target-directory=/ws/.claude/agents")).toContain("/ws/.claude/agents");
      expect(targetPaths("cp notes.md --target-directory=agents")).toContain("/ws/agents");
    });

    it("labels a verb's targets with the verb that writes them", () => {
      const targets = writeTargets("rm -rf /tmp/scratch", "rm", [], CWD);
      expect(targets).toContainEqual({ path: "/tmp/scratch", why: "`rm` writes to" });
    });
  });

  describe("whole-directory targets", () => {
    it.each(["*", ".", "./", "*/", "*.*"])("reads `rm -rf %s` as a write to the cwd itself", (token) => {
      const targets = writeTargets(`rm -rf ${token}`, "rm", [], CWD);
      expect(targets).toContainEqual({ path: CWD, why: "`rm` targets the working directory" });
    });

    it("reads a quoted glob the same way", () => {
      expect(targetPaths("rm -rf \"*\"")).toContain(CWD);
    });

    it("does so for a verb whose bare arguments are otherwise not paths", () => {
      expect(targetPaths("git stash push .")).toEqual([CWD]);
    });

    it("does not report the cwd for a write that names something else", () => {
      expect(targetPaths("rm -rf build/Old")).not.toContain(CWD);
      expect(targetPaths("touch /tmp/marker")).not.toContain(CWD);
    });

    it("reads `git clean` with a force or ignored-files flag as a write to the cwd", () => {
      for (const cmd of ["git clean -fdx", "git clean -f", "git clean -x", "git clean -d -f", "git clean -xdf"]) {
        const targets = writeTargets(cmd, writeVerbIn(cmd), [], CWD);
        expect(targets, cmd).toContainEqual({ path: CWD, why: "`git clean` targets the working directory" });
      }
    });

    it("does not read a dry-run `git clean -n` as a write to the cwd", () => {
      expect(targetPaths("git clean -n")).not.toContain(CWD);
      expect(targetPaths("git clean --dry-run")).not.toContain(CWD);
    });

    it("reads `git reset --hard` as discarding the cwd", () => {
      for (const cmd of ["git reset --hard", "git reset --hard HEAD~1", "git reset -q --hard"]) {
        const targets = writeTargets(cmd, writeVerbIn(cmd), [], CWD);
        expect(targets, cmd).toContainEqual({ path: CWD, why: "`git reset --hard` discards the working directory" });
      }
    });

    it("reads `git reset --merge` as a write to the cwd too", () => {
      expect(targetPaths("git reset --merge")).toContain(CWD);
      expect(targetPaths("git reset --merge ORIG_HEAD")).toContain(CWD);
    });

    it("does not read a `git reset` that keeps the working tree as discarding it", () => {
      expect(targetPaths("git reset --soft HEAD~1")).not.toContain(CWD);
      expect(targetPaths("git reset HEAD~1")).not.toContain(CWD);
      expect(targetPaths("git reset --mixed")).not.toContain(CWD);
    });
  });

  describe("a segment repointed with `git -C` / `--work-tree`", () => {
    it("aims `git clean` at the named directory, not the process cwd", () => {
      const paths = targetPaths("git -C /tmp/wt clean -fdx");
      expect(paths).toContain("/tmp/wt");
      expect(paths).not.toContain(CWD);
    });

    it("aims `git reset --hard` at the named directory", () => {
      const paths = targetPaths("git --work-tree=/tmp/wt reset --hard");
      expect(paths).toContain("/tmp/wt");
      expect(paths).not.toContain(CWD);
    });

    it("aims a whole-directory token at the named directory", () => {
      const cmd = "git -C /tmp/wt checkout .";
      const targets = writeTargets(cmd, writeVerbIn(cmd), [], CWD);
      expect(targets).toContainEqual({ path: "/tmp/wt", why: "`git checkout` targets the working directory" });
      expect(targets.map((target) => target.path)).not.toContain(CWD);
    });

    it("resolves a relative pathspec against the named directory", () => {
      const paths = targetPaths("git -C /tmp/wt checkout src/a.ts");
      expect(paths).toContain("/tmp/wt/src/a.ts");
      expect(paths).not.toContain("/ws/src/a.ts");
    });

    it("expands a home-relative `-C` directory", () => {
      expect(targetPaths("git -C ~/wt clean -fdx")).toContain(join(homedir(), "wt"));
    });

    it("repoints only its own segment", () => {
      const paths = targetPaths("git -C /tmp/wt status && rm -rf build/Old");
      expect(paths).toContain("/ws/build/Old");
      expect(paths).not.toContain("/tmp/wt/build/Old");
    });
  });

  describe("compound commands", () => {
    it("holds a verb only to the words of its own segment", () => {
      // The `sed` program's lone `/` belongs to a read; held against `rm` it
      // would be an ancestor of every protected path.
      const paths = targetPaths("xcodebuild -scheme App | sed 's/^/  /' ; rm -rf /tmp/scratch");
      expect(paths).toContain("/tmp/scratch");
      expect(paths).not.toContain("/");
    });

    it("ignores the path arguments of a segment that only reads", () => {
      const paths = targetPaths("cat /etc/hosts && rm -rf /tmp/scratch");
      expect(paths).toContain("/tmp/scratch");
      expect(paths).not.toContain("/etc/hosts");
    });

    it("collects the targets of every writing segment", () => {
      const paths = targetPaths("rm -rf /tmp/a; touch /tmp/b\nmkdir -p /tmp/c && cp x.txt /tmp/d || mv y.txt /tmp/e");
      for (const path of ["/tmp/a", "/tmp/b", "/tmp/c", "/tmp/d", "/tmp/e"]) expect(paths, path).toContain(path);
    });

    it("labels each target with its own segment's verb", () => {
      const cmd = "mkdir -p /tmp/out && git clean -fdx";
      const targets = writeTargets(cmd, writeVerbIn(cmd), [], CWD);
      expect(targets).toContainEqual({ path: "/tmp/out", why: "`mkdir` writes to" });
      expect(targets).toContainEqual({ path: CWD, why: "`git clean` targets the working directory" });
    });

    it("does not split a segment at an operator inside quotes", () => {
      // The quoted `;` is part of the commit message, so `docs/a.md` is still an
      // argument of the one `git commit` segment.
      expect(targetPaths("git commit -m \"one; two\" docs/a.md")).toContain("/ws/docs/a.md");
    });

    it("reports redirections and verb targets together", () => {
      const paths = targetPaths("rm -rf /tmp/scratch > /tmp/rm.log");
      expect(paths).toContain("/tmp/rm.log");
      expect(paths).toContain("/tmp/scratch");
    });
  });
});

// Four shapes the parsing reads the way the shell does: a `>&` redirection to
// a file, a path with a quoted or escaped space, `..` as a whole-directory
// target, and a command named with a path. Each block holds the shape and the
// neighbours it must not disturb.

describe("redirectTargets — `>&` to a file", () => {
  it.each([
    ["echo hi >& /sec/x", ["/sec/x"]],
    ["echo hi >&/sec/x", ["/sec/x"]],
    ["make >& build.log", ["build.log"]],
    ["make >&build.log", ["build.log"]],
    ["make >& ~/build.log", ["~/build.log"]],
    ["make >& \"/sec/my log.txt\"", ["/sec/my log.txt"]],
    ["make >& /sec/x; ls", ["/sec/x"]],
    ["make >& /sec/a 2> /sec/b", ["/sec/a", "/sec/b"]],
    ["make >& _log", ["_log"]],
    ["make >&_log", ["_log"]],
    ["make >& -log", ["-log"]],
    ["make >& 2fast", ["2fast"]],
    ["make >& 2-x", ["2-x"]],
  ])("finds the file in `%s`", (cmd, targets) => {
    expect(redirectTargets(cmd)).toEqual(targets);
  });

  it.each([
    ["make &> /sec/x", ["/sec/x"]],
    ["make &>/sec/x", ["/sec/x"]],
    ["make &>> /sec/x", ["/sec/x"]],
    ["make &>>/sec/x", ["/sec/x"]],
  ])("still finds the `&>` spelling in `%s`", (cmd, targets) => {
    expect(redirectTargets(cmd)).toEqual(targets);
  });

  it.each([
    "echo oops >&2",
    "echo oops 1>&2",
    "make 2>&1",
    "make 2>&1 | tee",
    "exec 3>&-",
    "make >&-",
    "make 2>&-",
    "exec 3>&1 4>&2",
    "echo oops >& 2",
    "exec 3>&2-",
    "exec 3>&10",
  ])("reads `%s` as a file-descriptor duplication or close, which writes no file", (cmd) => {
    expect(redirectTargets(cmd)).toEqual([]);
  });

  it("finds each of several redirections written with no space between them", () => {
    expect(redirectTargets("echo >/tmp/log2>/sec/x")).toEqual(["/tmp/log2", "/sec/x"]);
    expect(redirectTargets("echo >&2>/sec/x")).toEqual(["/sec/x"]);
    expect(redirectTargets("echo >/tmp/a>>/tmp/b2>&1")).toEqual(["/tmp/a", "/tmp/b2"]);
    expect(redirectTargets("make >&/sec/a2>/sec/b")).toEqual(["/sec/a2", "/sec/b"]);
    expect(redirectTargets("echo >\"/tmp/my log2\">/sec/x")).toEqual(["/tmp/my log2", "/sec/x"]);
  });

  it("keeps the file next to a duplication", () => {
    expect(redirectTargets("make > /dev/null 2>&1")).toEqual(["/dev/null"]);
    expect(redirectTargets("make 2>&1 > /sec/x")).toEqual(["/sec/x"]);
    expect(redirectTargets("make >&2 2> /sec/err")).toEqual(["/sec/err"]);
  });

  it("reads a quoted `>&` as data", () => {
    expect(redirectTargets("echo 'a >& /sec/x'")).toEqual([]);
    expect(redirectTargets("echo \"a >&/sec/x\"")).toEqual([]);
  });
});

describe("redirectTargets — a target with a space in it", () => {
  it.each([
    ["echo x > \"/data/My Docs/secret/f\"", "/data/My Docs/secret/f"],
    ["echo x > '/data/My Docs/secret/f'", "/data/My Docs/secret/f"],
    ["echo x > /data/My\\ Docs/secret/f", "/data/My Docs/secret/f"],
    ["echo x >\"/data/My Docs/secret/f\"", "/data/My Docs/secret/f"],
    ["echo x >> \"/data/My Docs/secret/f\"", "/data/My Docs/secret/f"],
    ["echo x > /data/\"My Docs\"/secret/f", "/data/My Docs/secret/f"],
    ["echo x > \"/data/My Docs\"/secret/f", "/data/My Docs/secret/f"],
    ["echo x > \"notes and more.txt\"", "notes and more.txt"],
    ["echo x > \"/data/R&D/a;b/f\"", "/data/R&D/a;b/f"],
    ["echo x > \"/data/say \\\"hi\\\"/f\"", "/data/say \"hi\"/f"],
  ])("keeps the target of `%s` whole", (cmd, target) => {
    expect(redirectTargets(cmd)).toEqual([target]);
  });

  it("ends the target where the quoted word ends", () => {
    expect(redirectTargets("echo x > \"/data/My Docs/f\" extra")).toEqual(["/data/My Docs/f"]);
    expect(redirectTargets("echo x > \"/data/My Docs/f\"; ls > /tmp/out")).toEqual(["/data/My Docs/f", "/tmp/out"]);
    expect(redirectTargets("echo x > /data/My\\ Docs/f && ls")).toEqual(["/data/My Docs/f"]);
  });

  it("still reads an operator inside quotes as data", () => {
    expect(redirectTargets("echo \"a > b\"")).toEqual([]);
    expect(redirectTargets("echo 'x && rm -rf /' > /tmp/out")).toEqual(["/tmp/out"]);
    expect(redirectTargets("echo \"a > /data/My Docs/f\"")).toEqual([]);
  });

  it("reads every `>` as an operator when asked to disregard the quote state", () => {
    // A piece cut out of a longer command can hold half of a quoted run.
    expect(redirectTargets("date)\" > notes/a.txt")).toEqual([]);
    expect(redirectTargets("date)\" > notes/a.txt", true)).toEqual(["notes/a.txt"]);
    expect(redirectTargets("date)\" > \"notes/a b.txt\"", true)).toEqual(["notes/a b.txt"]);
    expect(redirectTargets("echo hi > /tmp/out 2>&1", true)).toEqual(["/tmp/out"]);
  });
});

describe("shellWords", () => {
  it.each([
    ["rm -rf build", ["rm", "-rf", "build"]],
    ["rm -rf \"/data/My Docs/secret\"", ["rm", "-rf", "/data/My Docs/secret"]],
    ["rm -rf '/data/My Docs/secret'", ["rm", "-rf", "/data/My Docs/secret"]],
    ["rm -rf /data/My\\ Docs/secret", ["rm", "-rf", "/data/My Docs/secret"]],
    ["cat /data/\"My Docs\"/a 'b c'", ["cat", "/data/My Docs/a", "b c"]],
    ["echo \"say \\\"hi\\\" now\"", ["echo", "say \"hi\" now"]],
    ["echo 'a\\b'", ["echo", "a\\b"]],
    ["echo \"\" x", ["echo", "", "x"]],
    ["  ls   -la  ", ["ls", "-la"]],
    ["", []],
  ])("splits %j at unquoted whitespace only", (text, words) => {
    expect(shellWords(text)).toEqual(words);
  });

  it("leaves the operators inside the words unless told to split at them", () => {
    expect(shellWords("cat</etc/hosts")).toEqual(["cat</etc/hosts"]);
    expect(shellWords("cat</etc/hosts", "<>")).toEqual(["cat", "/etc/hosts"]);
    expect(shellWords("ls \"a<b\"", "<>")).toEqual(["ls", "a<b"]);
  });

  it("reads a quote that never closes as quoting nothing", () => {
    expect(shellWords("echo \"a b")).toEqual(["echo", "a", "b"]);
    expect(shellWords("echo it's here")).toEqual(["echo", "its", "here"]);
  });
});

describe("argumentWords", () => {
  it.each([
    ["rm \"trip notes.md\" > /tmp/log", ["rm", "trip notes.md"]],
    ["rm a.md >> /tmp/log", ["rm", "a.md"]],
    ["rm a.md >/tmp/log", ["rm", "a.md"]],
    ["rm a.md 2>&1", ["rm", "a.md"]],
    ["rm a.md 2> /tmp/err", ["rm", "a.md"]],
    ["rm a.md &> /tmp/all", ["rm", "a.md"]],
    ["rm a.md >& /tmp/all", ["rm", "a.md"]],
    ["rm a.md >&/tmp/all", ["rm", "a.md"]],
    ["cat <<EOF", ["cat"]],
    ["wc -l < /tmp/in", ["wc", "-l"]],
  ])("drops the redirections of `%s` and keeps the command and its arguments", (segment, words) => {
    expect(argumentWords(segment)).toEqual(words);
  });
});

describe("pathishTokens — a path with a space in it", () => {
  it.each([
    ["cat \"/data/My Docs/secret\"", "/data/My Docs/secret"],
    ["cat '/data/My Docs/secret'", "/data/My Docs/secret"],
    ["cat /data/My\\ Docs/secret", "/data/My Docs/secret"],
    ["cat \"sub dir/notes.md\"", "sub dir/notes.md"],
    ["cat ~/\"My Docs\"/secret", "~/My Docs/secret"],
    ["tar -xf a.tar --directory=\"/data/My Docs\"", "/data/My Docs"],
  ])("reports the whole path named by `%s`", (cmd, path) => {
    expect(pathishTokens(cmd)).toContain(path);
  });

  it("keeps a quoted shell operator inside the path", () => {
    expect(pathishTokens("cat \"/data/R&D/my file\"")).toContain("/data/R&D/my file");
  });

  it("still sees the paths inside a quoted command", () => {
    expect(pathishTokens("sh -c 'cat /etc/hosts'")).toContain("/etc/hosts");
    expect(pathishTokens("echo \"$(cat /etc/hosts)\"")).toContain("/etc/hosts");
  });

  it("adds nothing for a command with no quoted space", () => {
    expect(pathishTokens("cat \"/etc/hosts\" /tmp/a")).toEqual(["/etc/hosts", "/tmp/a"]);
  });
});

describe("writeTargets — a path with a space in it", () => {
  it.each([
    ["rm -rf \"/data/My Docs/secret\"", "/data/My Docs/secret"],
    ["rm -rf '/data/My Docs/secret'", "/data/My Docs/secret"],
    ["rm -rf /data/My\\ Docs/secret", "/data/My Docs/secret"],
    ["rm -rf ~/\"My Docs\"/secret", "~/My Docs/secret"],
    ["rm -rf \"My Docs/secret\"", "/ws/My Docs/secret"],
    ["rm -rf \"My Docs\"", "/ws/My Docs"],
    ["cp notes.md --target-directory=\"/data/My Docs\"", "/data/My Docs"],
    ["echo x > \"/data/My Docs/secret/f\"", "/data/My Docs/secret/f"],
    ["ls && rm -rf \"/data/My Docs/secret\" | cat", "/data/My Docs/secret"],
    ["rm -rf \"/data/R&D/my file\"", "/data/R&D/my file"],
    ["rm -rf \"/data/a;b/c|d\"", "/data/a;b/c|d"],
    ["ls; rm -rf '/data/R&D/my file' && pwd", "/data/R&D/my file"],
    ["rm -rf /data/R\\&D/x", "/data/R&D/x"],
  ])("reports the whole path written by `%s`", (cmd, path) => {
    expect(targetPaths(cmd)).toContain(path);
  });

  it("splits the segments of a compound command the same way as before", () => {
    const paths = targetPaths("cat \"/etc/a b\" && rm -rf \"/tmp/x y\"; touch /tmp/z");
    expect(paths).toContain("/tmp/x y");
    expect(paths).toContain("/tmp/z");
    expect(paths).not.toContain("/etc/a b");
  });

  it("follows a quoted `git -C` directory with a space in it", () => {
    const paths = targetPaths("git -C \"/tmp/my wt\" clean -fdx");
    expect(paths).toContain("/tmp/my wt");
    expect(paths).not.toContain(CWD);
    expect(targetPaths("git -C \"/tmp/my wt\" checkout src/a.ts")).toContain("/tmp/my wt/src/a.ts");
  });

  it("still sees the verb and the path inside a quoted command", () => {
    expect(targetPaths("sh -c 'rm -rf /tmp/scratch'")).toContain("/tmp/scratch");
    expect(targetPaths("echo \"$(rm -rf /tmp/scratch)\"")).toContain("/tmp/scratch");
    expect(targetPaths("bash -c \"git -C /tmp/wt clean -fdx\"")).toContain("/tmp/wt");
  });

  it("does not turn a quoted message into a target of its own", () => {
    expect(targetPaths("git commit -m \"one two three\"")).toEqual([]);
    expect(targetPaths("git commit -m \"fix the build\" docs/a.md")).toEqual(["/ws/docs/a.md"]);
  });
});

describe("commandSegments — operators inside quotes", () => {
  it("keeps `echo 'x && rm -rf /'` as one segment", () => {
    expect(commandSegments("echo 'x && rm -rf /'")).toEqual(["echo 'x    rm -rf /'"]);
    expect(commandSegments("echo \"a > b\"")).toHaveLength(1);
  });
});

describe("writeTargets — `..` is the parent directory", () => {
  const cwd = "/base/ws";

  it.each(["..", "../"])("reads `rm -rf %s` as a write to the parent of the cwd", (token) => {
    const cmd = `rm -rf ${token}`;
    const targets = writeTargets(cmd, "rm", [], cwd);
    expect(targets).toContainEqual({ path: "/base", why: "`rm` targets the parent of the working directory" });
    expect(targets.map((target) => target.path)).not.toContain(cwd);
  });

  it("does so for a verb whose bare arguments are otherwise not paths", () => {
    expect(targetPaths("git stash push ..", cwd)).toEqual(["/base"]);
  });

  it("stops at the filesystem root", () => {
    expect(targetPaths("rm -rf ..", "/")).toContain("/");
  });

  it("resolves against the directory `git -C` names", () => {
    const paths = targetPaths("git -C /tmp/wt checkout ..", cwd);
    expect(paths).toContain("/tmp");
    expect(paths).not.toContain("/base");
    expect(targetPaths("git --work-tree=/tmp/deep/wt checkout ../", cwd)).toContain("/tmp/deep");
  });

  it("leaves a path that merely starts with `..` as it was", () => {
    expect(targetPaths("rm -rf ../x", cwd)).toEqual(["/base/ws/rm", "/base/x"]);
    expect(targetPaths("rm -rf ../sibling/x", cwd)).toContain("/base/sibling/x");
    expect(targetPaths("rm -rf ../..", cwd)).toContain("/");
    expect(targetPaths("rm -rf ..notes", cwd)).toContain("/base/ws/..notes");
  });

  it("leaves `.` and `*` on the cwd itself", () => {
    expect(targetPaths("rm -rf .", cwd)).toContain(cwd);
    expect(targetPaths("rm -rf .", cwd)).not.toContain("/base");
    expect(targetPaths("rm -rf *", cwd)).not.toContain("/base");
  });
});

describe("writeVerbIn — a command named with a path", () => {
  it.each([
    ["/bin/rm -rf x", "rm"],
    ["/usr/bin/tee f", "tee"],
    ["./bin/mkdir out", "mkdir"],
    ["../tools/bin/touch marker", "touch"],
    ["~/bin/cp a b", "cp"],
    ["\"/bin/rm\" -rf x", "rm"],
    ["/usr/bin/git push origin main", "git push"],
    ["/usr/bin/git -C /repo commit -m message", "git commit"],
    ["/usr/bin/sed -i s/a/b/ notes.txt", "sed -i"],
    ["/usr/bin/find . -name stale -delete", "find -delete"],
    ["./node_modules/.bin/npm ci", "npm ci"],
    ["/opt/homebrew/bin/brew install tool", "brew"],
    ["\"/opt/my tools/rm\" -rf x", "rm"],
    ["/opt/my\\ tools/rm -rf x", "rm"],
    ["ls && '/opt/my tools/git' push", "git push"],
  ])("matches `%s` by the command's basename", (cmd, verb) => {
    expect(writeVerbIn(cmd)).toBe(verb);
  });

  it.each([
    ["ls && /bin/rm x", "rm"],
    ["ls; /bin/rm x", "rm"],
    ["cat list | /usr/bin/tee out", "tee"],
    ["echo $(/bin/rm x)", "rm"],
    ["echo `/bin/rm x`", "rm"],
    ["echo \"$(/bin/rm x)\"", "rm"],
    ["(/bin/rm x)", "rm"],
    ["sudo /bin/rm x", "rm"],
    ["sudo -n /bin/rm x", "rm"],
    ["FOO=1 /bin/rm x", "rm"],
    ["env FOO=1 /bin/rm x", "rm"],
    ["for f in a b; do /bin/rm $f; done", "rm"],
    ["if true; then /bin/rm x; fi", "rm"],
    ["{ /bin/rm x; }", "rm"],
  ])("finds the command word of each command in `%s`", (cmd, verb) => {
    expect(writeVerbIn(cmd)).toBe(verb);
  });

  it.each([
    "cat /tmp/rm",
    "ls -la /usr/bin/tee",
    "file /bin/rm",
    "which /bin/mkdir",
    "echo /bin/rm x",
    "/bin/ls /tmp/rm",
    "/usr/bin/git status",
    "/usr/bin/git log /tmp/push",
    "/usr/bin/git log --oneline",
    "/usr/bin/sed -n 1,5p notes.txt",
    "./node_modules/.bin/tsc --noEmit",
    "/bin/ls rmdirs/",
    "sudo ls /bin/rm",
    "cat \"/opt/my tools/rm\"",
    "\"/opt/my tools/ls\" /tmp/rm",
  ])("does not read a path in argument position as a verb: `%s`", (cmd) => {
    expect(writeVerbIn(cmd)).toBeNull();
  });
});

describe("writeTargets — a command named with a path", () => {
  it("reports what the command writes, and not the program itself", () => {
    const paths = targetPaths("/bin/rm -rf /tmp/scratch");
    expect(paths).toEqual(["/tmp/scratch"]);
  });

  it("labels the target with the verb, not the path it was run from", () => {
    const cmd = "/bin/rm -rf /tmp/scratch";
    expect(writeTargets(cmd, writeVerbIn(cmd), [], CWD)).toEqual([{ path: "/tmp/scratch", why: "`rm` writes to" }]);
  });

  it("resolves the bare arguments of a path-qualified verb as paths", () => {
    expect(targetPaths("/bin/rm -rf memory")).toEqual(["/ws/memory"]);
    expect(targetPaths("sudo /bin/rm -rf memory")).toContain("/ws/memory");
    expect(targetPaths("/usr/bin/git clean -fdx")).toContain(CWD);
    expect(targetPaths("/usr/bin/git -C /tmp/wt reset --hard")).toContain("/tmp/wt");
  });

  it("does not report the program run inside a command substitution either", () => {
    for (const cmd of ["echo $(/bin/rm /tmp/ok)", "echo `/bin/rm /tmp/ok`", "echo \"$(/bin/rm /tmp/ok)\""]) {
      expect(targetPaths(cmd), cmd).toContain("/tmp/ok");
      expect(targetPaths(cmd), cmd).not.toContain("/bin/rm");
    }
    const nested = targetPaths("/bin/cp $(/usr/bin/tee /tmp/a) /tmp/b");
    expect(nested).toEqual(expect.arrayContaining(["/tmp/a", "/tmp/b"]));
    expect(nested).not.toContain("/bin/cp");
    expect(nested).not.toContain("/usr/bin/tee");
  });

  it("does not report a program path with a space in it, whole or in pieces", () => {
    expect(targetPaths("\"/opt/my tools/rm\" -rf /tmp/ok")).toEqual(["/tmp/ok"]);
    expect(targetPaths("/opt/my\\ tools/rm -rf /tmp/ok")).toEqual(["/tmp/ok"]);
    expect(targetPaths("ls && \"/opt/my tools/rm\" -rf \"/tmp/a b\"")).toEqual(["/tmp/a", "/ws/b", "/tmp/a b"]);
  });

  it("does not report a program path with a quoted operator in it", () => {
    expect(targetPaths("\"/opt/R&D/rm\" -rf /tmp/ok")).toEqual(["/tmp/ok"]);
  });

  it("still reports the same path when it is named again as an argument", () => {
    expect(targetPaths("\"/opt/my tools/rm\" \"/opt/my tools/rm\"")).toContain("/opt/my tools/rm");
    expect(targetPaths("/bin/rm /bin/rm")).toEqual(["/bin/rm"]);
  });

  it("keeps a path in argument position as a target", () => {
    expect(targetPaths("touch /tmp/rm")).toContain("/tmp/rm");
    expect(targetPaths("/bin/cp /bin/rm /tmp/copy")).toEqual(["/bin/rm", "/tmp/copy"]);
  });
});

describe("commandWordIndex", () => {
  it.each([
    [["rm", "x"], 0],
    [["FOO=1", "rm", "x"], 1],
    [["sudo", "-n", "rm", "x"], 2],
    [["env", "FOO=1", "/bin/rm", "x"], 2],
    [["FOO=1"], -1],
    [[], -1],
  ])("finds the command word of %j", (tokens, index) => {
    expect(commandWordIndex(tokens)).toBe(index);
  });
});

describe("pathQualifiedVerbIndex", () => {
  it.each([
    [["/bin/rm", "x"], 0],
    [["sudo", "/bin/rm", "x"], 1],
    [["do", "/bin/rm", "x"], 1],
    [["/usr/bin/git", "status"], 0],
  ])("points at the write command named with a path in %j", (tokens, index) => {
    expect(pathQualifiedVerbIndex(tokens)).toBe(index);
  });

  it.each([
    [["rm", "x"]],
    [["cat", "/tmp/rm"]],
    [["/bin/ls", "/tmp/rm"]],
    [["./node_modules/.bin/tsc"]],
    [[]],
  ])("is -1 for %j", (tokens) => {
    expect(pathQualifiedVerbIndex(tokens)).toBe(-1);
  });
});

describe("segmentSpans", () => {
  it("gives each segment as commandSegments does, and as typed", () => {
    expect(segmentSpans("ls; rm \"/data/R&D/x\" && pwd")).toEqual([
      { segment: "ls", source: "ls" },
      { segment: "rm \"/data/R D/x\"", source: "rm \"/data/R&D/x\"" },
      { segment: "pwd", source: "pwd" },
    ]);
    expect(segmentSpans(" \n ; ")).toEqual([]);
  });
});

describe("segmentWords", () => {
  const words = (cmd: string) => segmentWords(segmentSpans(cmd)[0]);

  it("holds no whole word for a command the flat cut already reads right", () => {
    expect(words("rm -rf /tmp/a build")).toEqual({
      flat: ["rm", "-rf", "/tmp/a", "build"],
      whole: [],
      repoints: [["rm", "-rf", "/tmp/a", "build"], ["rm", "-rf", "/tmp/a", "build"]],
    });
  });

  it("adds the whole word next to the pieces the flat cut made of it", () => {
    const { flat, whole } = words("rm -rf \"/data/My Docs/x\" /tmp/a");
    expect(flat).toEqual(["rm", "-rf", "/data/My", "Docs/x", "/tmp/a"]);
    expect(whole).toEqual(["/data/My Docs/x"]);
    expect(words("rm /data/My\\ Docs/x").whole).toEqual(["/data/My Docs/x"]);
    expect(words("rm \"/data/R&D/x\"").whole).toEqual(["/data/R&D/x"]);
  });

  it("leaves the program out of both lists", () => {
    expect(words("/bin/rm -rf /tmp/a")).toMatchObject({ flat: ["-rf", "/tmp/a"], whole: [] });
    expect(words("\"/opt/my tools/rm\" \"/tmp/a b\"")).toMatchObject({ flat: ["/tmp/a", "b"], whole: ["/tmp/a b"] });
  });

  it("keeps the flat reading of a quoted command", () => {
    const { flat, whole } = words("sh -c 'rm -rf /etc/hosts'");
    expect(flat).toEqual(["sh", "-c", "rm", "-rf", "/etc/hosts"]);
    expect(whole).toEqual(["rm -rf /etc/hosts"]);
  });

  it("offers the quote-aware words first to look for `git -C` in", () => {
    const { repoints } = words("git -C \"/tmp/my wt\" clean");
    expect(repoints.map((list) => segmentCwd(list, CWD))).toEqual(["/tmp/my wt", "/tmp/my"]);
  });
});

describe("isCutOf", () => {
  it.each([
    ["/data/My", "/data/My Docs/x"],
    ["/data/My", "/data/My\tDocs"],
    ["/data/R", "/data/R&D/x"],
    ["~/My", "~/My Docs"],
  ])("%j is what the flat cut leaves of %j", (piece, word) => {
    expect(isCutOf(piece, word)).toBe(true);
  });

  it.each([
    ["/data/My", "/data/My"],
    ["/data/My", "/data/MyDocs/x"],
    ["/data/My", "/data/My/Docs x"],
    ["/data/My Docs", "/data/My"],
    ["/data/M", "/data/My Docs"],
    ["/etc/hosts", "rm -rf /etc/hosts"],
  ])("%j is not a cut of %j", (piece, word) => {
    expect(isCutOf(piece, word)).toBe(false);
  });
});

// Containment, against a real tree:
//
//   <root>/protected/inner/           the protected directory
//   <root>/protected/out   -> <root>/open        (a link leading OUT of it)
//   <root>/protected/deep  -> <root>/protected/inner/deeper (two folders down, inside it)
//   <root>/protected/high  -> <root>/open/far
//   <root>/protected/third -> high/../tdir       (stored relative: Node's JS realpath reads
//                                                   <root>/protected/tdir, the kernel opens <root>/open/tdir)
//   <root>/protected-sibling/         shares the name prefix, nothing else
//   <root>/open/                      an unprotected directory
//   <root>/open/link       -> <root>/protected   (a link leading INTO it)
//   <root>/open/uplink     -> <root>             (a link to its PARENT)
//   <root>/alias           -> <root>/protected   (another spelling of the root)

const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-bash-write-targets-")));
const protectedDir = join(root, "protected");
const siblingDir = join(root, "protected-sibling");
const openDir = join(root, "open");
const aliasDir = join(root, "alias");
mkdirSync(join(protectedDir, "inner", "deeper"), { recursive: true });
mkdirSync(siblingDir);
mkdirSync(openDir);
symlinkSync(openDir, join(protectedDir, "out"));
symlinkSync(join(protectedDir, "inner", "deeper"), join(protectedDir, "deep"));
mkdirSync(join(openDir, "far"));
mkdirSync(join(openDir, "tdir"));
mkdirSync(join(protectedDir, "tdir"));
symlinkSync(join(openDir, "far"), join(protectedDir, "high"));
symlinkSync("high/../tdir", join(protectedDir, "third"));
symlinkSync(protectedDir, join(openDir, "link"));
symlinkSync(root, join(openDir, "uplink"));
symlinkSync(protectedDir, aliasDir);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A directory under the home that nothing creates. The home is not the
 *  developer's: tests/setup/isolate-home.ts points HOME at a fresh, empty
 *  directory for each test file before this module loads. */
const homeVault = join(homedir(), "bash-write-targets-vault");

describe("landsIn", () => {
  it("is true for a path that names a file by volume and inode, which no realpath places", () => {
    const st = statSync(protectedDir);
    expect(landsIn(`/.vol/${st.dev}/${st.ino}/x.txt`, [protectedDir], root, false)).toBe(true);
    expect(landsIn(`/.vol/1/2`, [join(root, "anywhere")], root, false)).toBe(true);
    expect(landsIn(`/.vol/1/2`, [], root, false)).toBe(false);
  });

  it("is true for the root itself and for anything under it", () => {
    expect(landsIn(protectedDir, [protectedDir], root, false)).toBe(true);
    expect(landsIn(join(protectedDir, "inner"), [protectedDir], root, false)).toBe(true);
    expect(landsIn(`${protectedDir}/`, [protectedDir], root, false)).toBe(true);
  });

  it("is true for a file under the root that does not exist yet", () => {
    expect(landsIn(join(protectedDir, "inner", "new", "file.txt"), [protectedDir], root, false)).toBe(true);
  });

  it("is false for a path outside every root", () => {
    expect(landsIn(openDir, [protectedDir], root, false)).toBe(false);
    expect(landsIn(join(openDir, "file.txt"), [protectedDir], root, false)).toBe(false);
    expect(landsIn("/", [protectedDir], root, false)).toBe(false);
  });

  it("is false when there are no roots", () => {
    expect(landsIn(protectedDir, [], root, false)).toBe(false);
    expect(landsIn(protectedDir, [], root, true)).toBe(false);
  });

  it("matches any one of several roots", () => {
    expect(landsIn(join(openDir, "file.txt"), [protectedDir, openDir], root, false)).toBe(true);
    expect(landsIn(join(siblingDir, "file.txt"), [protectedDir, openDir], root, false)).toBe(false);
  });

  it("does not match a sibling that merely shares the root's name as a prefix", () => {
    expect(landsIn(siblingDir, [protectedDir], root, false)).toBe(false);
    expect(landsIn(join(siblingDir, "file.txt"), [protectedDir], root, false)).toBe(false);
    expect(landsIn(`${protectedDir}.bak`, [protectedDir], root, false)).toBe(false);
  });

  it("resolves a relative path against the cwd it is given", () => {
    expect(landsIn("protected/inner/file.txt", [protectedDir], root, false)).toBe(true);
    expect(landsIn("inner/file.txt", [protectedDir], protectedDir, false)).toBe(true);
    expect(landsIn("inner/file.txt", [protectedDir], openDir, false)).toBe(false);
  });

  it("collapses `..` before judging", () => {
    expect(landsIn(join(openDir, "..", "protected", "inner"), [protectedDir], root, false)).toBe(true);
    expect(landsIn(`${protectedDir}/inner/../../open/file.txt`, [protectedDir], root, false)).toBe(false);
  });

  it("expands a home-relative path before judging it", () => {
    expect(landsIn("~/bash-write-targets-vault/key", [homeVault], root, false)).toBe(true);
    expect(landsIn("~/bash-write-targets-elsewhere/key", [homeVault], root, false)).toBe(false);
    expect(landsIn("~", [homedir()], root, false)).toBe(true);
  });

  it("denies a differently-cased spelling of the root", () => {
    // Holds on either kind of volume: this is the deny side, where a spelling
    // that slips past the comparison is a bypass.
    expect(landsIn(join(root, "PROTECTED", "inner", "file.txt"), [protectedDir], root, false)).toBe(true);
    expect(landsIn(join(root, "Protected"), [protectedDir], root, false)).toBe(true);
  });

  it("denies a symlink that leads into the root, though nothing in the path spells it", () => {
    expect(landsIn(join(openDir, "link"), [protectedDir], root, false)).toBe(true);
    expect(landsIn(join(openDir, "link", "inner", "file.txt"), [protectedDir], root, false)).toBe(true);
    expect(landsIn("open/link/new.txt", [protectedDir], root, false)).toBe(true);
  });

  it("still denies on the spelling when a symlink inside the root leads out of it", () => {
    expect(landsIn(join(protectedDir, "out", "file.txt"), [protectedDir], root, false)).toBe(true);
    expect(landsIn(join(root, "PROTECTED", "out", "file.txt"), [protectedDir], root, false)).toBe(true);
  });

  it("matches a root configured through a symlink against the real path", () => {
    expect(landsIn(join(protectedDir, "inner", "file.txt"), [aliasDir], root, false)).toBe(true);
    expect(landsIn(join(openDir, "file.txt"), [aliasDir], root, false)).toBe(false);
  });

  describe("includeAncestors", () => {
    it("is off for a read: an ancestor of the root is not inside it", () => {
      expect(landsIn(root, [protectedDir], root, false)).toBe(false);
      expect(landsIn("/", [protectedDir], root, false)).toBe(false);
    });

    it("is on for a write: destroying an ancestor destroys the root", () => {
      expect(landsIn(root, [protectedDir], root, true)).toBe(true);
      expect(landsIn("/", [protectedDir], root, true)).toBe(true);
      expect(landsIn(protectedDir, [join(protectedDir, "inner")], root, true)).toBe(true);
    });

    it("still matches the root and its contents", () => {
      expect(landsIn(protectedDir, [protectedDir], root, true)).toBe(true);
      expect(landsIn(join(protectedDir, "inner", "file.txt"), [protectedDir], root, true)).toBe(true);
    });

    it("does not make a sibling or an unrelated directory an ancestor", () => {
      expect(landsIn(openDir, [protectedDir], root, true)).toBe(false);
      expect(landsIn(siblingDir, [protectedDir], root, true)).toBe(false);
      expect(landsIn(join(root, "prot"), [protectedDir], root, true)).toBe(false);
    });

    it("sees an ancestor reached through a symlink", () => {
      expect(landsIn(join(openDir, "uplink"), [protectedDir], root, true)).toBe(true);
      expect(landsIn(join(openDir, "uplink"), [protectedDir], root, false)).toBe(false);
    });

    it("expands a home-relative ancestor", () => {
      expect(landsIn("~", [homeVault], root, true)).toBe(true);
      expect(landsIn("~", [homeVault], root, false)).toBe(false);
    });
  });
});

describe("landsInWriteRoot", () => {
  function profile(...writeRoots: string[]): AgentProfile {
    return { writeRoots, denyPaths: [], denyReadPaths: [], bash: "worktree" };
  }

  it("is false for a path that names a file by volume and inode, even inside a root", () => {
    const st = statSync(protectedDir);
    expect(landsInWriteRoot(`/.vol/${st.dev}/${st.ino}/file.txt`, profile(protectedDir), root)).toBe(false);
    expect(landsInWriteRoot(`/.vol/${st.dev}/${st.ino}/file.txt`, profile("/"), root)).toBe(false);
  });

  it("is true for the root itself and for anything under it", () => {
    expect(landsInWriteRoot(openDir, profile(openDir), root)).toBe(true);
    expect(landsInWriteRoot(join(openDir, "file.txt"), profile(openDir), root)).toBe(true);
  });

  it("is true for a path under the root that does not exist yet", () => {
    expect(landsInWriteRoot(join(openDir, "new", "deep", "file.txt"), profile(openDir), root)).toBe(true);
  });

  it("is false outside every root", () => {
    expect(landsInWriteRoot(join(protectedDir, "file.txt"), profile(openDir), root)).toBe(false);
    expect(landsInWriteRoot(root, profile(openDir), root)).toBe(false);
    expect(landsInWriteRoot("/", profile(openDir), root)).toBe(false);
  });

  it("is false for every path when the profile has no writeRoots", () => {
    expect(landsInWriteRoot(join(openDir, "file.txt"), profile(), root)).toBe(false);
    expect(landsInWriteRoot("/", profile(), root)).toBe(false);
  });

  it("matches any one of several roots", () => {
    expect(landsInWriteRoot(join(siblingDir, "file.txt"), profile(openDir, siblingDir), root)).toBe(true);
    expect(landsInWriteRoot(join(protectedDir, "file.txt"), profile(openDir, siblingDir), root)).toBe(false);
  });

  it("does not match a sibling that merely shares the root's name as a prefix", () => {
    expect(landsInWriteRoot(join(siblingDir, "file.txt"), profile(protectedDir), root)).toBe(false);
    expect(landsInWriteRoot(`${protectedDir}.bak`, profile(protectedDir), root)).toBe(false);
  });

  it("does not grant an ancestor of a root", () => {
    expect(landsInWriteRoot(protectedDir, profile(join(protectedDir, "inner")), root)).toBe(false);
  });

  it("resolves a relative path against the cwd it is given", () => {
    expect(landsInWriteRoot("open/file.txt", profile(openDir), root)).toBe(true);
    expect(landsInWriteRoot("file.txt", profile(openDir), openDir)).toBe(true);
    expect(landsInWriteRoot("file.txt", profile(openDir), protectedDir)).toBe(false);
  });

  it("does not let `..` climb out of a root", () => {
    expect(landsInWriteRoot(`${openDir}/../protected/file.txt`, profile(openDir), root)).toBe(false);
    expect(landsInWriteRoot(`${openDir}/sub/../file.txt`, profile(openDir), root)).toBe(true);
  });

  it("expands a home-relative path before judging it", () => {
    expect(landsInWriteRoot("~/bash-write-targets-vault/out.txt", profile(homeVault), root)).toBe(true);
    expect(landsInWriteRoot("~/bash-write-targets-elsewhere/out.txt", profile(homeVault), root)).toBe(false);
  });

  it("judges a symlink by where it lands: a link out of the root is not granted", () => {
    expect(landsInWriteRoot(join(openDir, "link", "inner", "file.txt"), profile(openDir), root)).toBe(false);
    expect(landsInWriteRoot(join(openDir, "uplink", "protected", "file.txt"), profile(openDir), root)).toBe(false);
  });

  it("is false when either reading leaves the root: the kernel walks `deep/../..` from the link's target, the CLI's file tools tidy it away first", () => {
    // Not join(): it would tidy the `..` away.
    expect(landsInWriteRoot(`${protectedDir}/deep/../../file.txt`, profile(protectedDir), root)).toBe(false);
    expect(landsInWriteRoot(`${protectedDir}/deep/file.txt`, profile(protectedDir), root)).toBe(true);
    expect(landsInWriteRoot(`${protectedDir}/deep/../file.txt`, profile(protectedDir), root)).toBe(true);
  });

  it("resolves the root by each realpath with the path: a root reached through a link whose stored target is in another case", () => {
    // Node's JS realpath keeps the case the link stores; the kernel's gives the folder's own.
    const upper = join(root, "upper-alias");
    symlinkSync(join(root, "PROTECTED"), upper);
    let folds = false;
    try { folds = statSync(join(root, "PROTECTED")).ino === statSync(protectedDir).ino; } catch { /* a disk that tells case apart */ }
    try {
      expect(landsInWriteRoot(join(upper, "file.txt"), profile(upper), root)).toBe(folds);
    } finally {
      rmSync(upper);
    }
  });

  it("is false when the kernel's realpath leaves the root though Node's JS one stays in it: a link's stored target walks `..` after another link", () => {
    expect(landsInWriteRoot(join(protectedDir, "third", "file.txt"), profile(protectedDir), root)).toBe(false);
    expect(landsInWriteRoot(join(protectedDir, "tdir", "file.txt"), profile(protectedDir), root)).toBe(true);
  });

  it("grants a path that reaches the root through a symlink", () => {
    expect(landsInWriteRoot(join(protectedDir, "out", "file.txt"), profile(openDir), root)).toBe(true);
  });

  it("matches a root configured through a symlink against the real path", () => {
    expect(landsInWriteRoot(join(protectedDir, "inner", "file.txt"), profile(aliasDir), root)).toBe(true);
    expect(landsInWriteRoot(join(openDir, "file.txt"), profile(aliasDir), root)).toBe(false);
  });

  it("does not grant a differently-cased spelling of a root", () => {
    // Holds on either kind of volume: this is the allow side, where a
    // comparison that over-matches hands out a write.
    expect(landsInWriteRoot(join(root, "OPEN", "file.txt"), profile(openDir), root)).toBe(false);
    expect(landsInWriteRoot(join(root, "Open"), profile(openDir), root)).toBe(false);
  });
});
