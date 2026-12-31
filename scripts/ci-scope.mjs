import { execFileSync } from "node:child_process";

// Other Markdown includes runtime prompts, packaged files and tables read by tests.
// Only edits to regular files qualify. With rename detection off, moves include a deletion.
const prose = new Set([
  "docs/channels.md",
  "docs/commands.md",
  "docs/flaky-tests.md",
  "docs/imessage-setup.md",
  "docs/regression-confidence.md",
  "docs/spaces-design.md",
  "docs/todos.md",
  "docs/web-ui.md",
]);

export function ciScope(event, base, parent, diff, parentPassed) {
  if (!base || base !== parent || !diff) return "full";
  const edits = diff.replace(/\n$/, "").split("\n");
  if (!edits.every((line) => {
    const match = /^:100644 100644 [a-f0-9]+ [a-f0-9]+ M\t(.+)$/.exec(line);
    return match && prose.has(match[1]);
  })) return "full";
  if (event === "pull_request") return "docs";
  // Concurrent main pushes can displace a pending run containing code.
  if (event === "push" && parentPassed(base)) return "docs";
  return "full";
}

function mainPassed(sha) {
  const path = `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&status=success`;
  try {
    return execFileSync("gh", ["api", path, "--jq", ".workflow_runs[0].head_sha"], { encoding: "utf8", timeout: 15000 }).trim() === sha;
  } catch {
    console.warn("Could not verify the preceding main run. Running full CI.");
    return false;
  }
}

if (process.argv[1] === import.meta.filename) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const parent = git("rev-parse", "HEAD^1").trim();
  const diff = git("diff", "--raw", "--no-renames", parent, "HEAD", "--");
  console.log(ciScope(process.env.GITHUB_EVENT_NAME, process.env.BASE_SHA, parent, diff, mainPassed));
}
