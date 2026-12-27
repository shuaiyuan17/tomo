# Regression confidence

The goal: a merged PR does not break what worked, and a new feature's defects are caught before it merges, even when a coding agent makes a large change on its own. More tests and higher coverage count only as far as they serve that.

These are the standing rules.

## What a PR that adds or changes behaviour owes

Most defects that escape are in a feature as it was written, in a path nobody ran. So such a PR is not done until:

- its journey has a row in the journey table, per channel and per session kind, or an explicit "not applicable" with the reason (`docs/channel-journeys.md`, `docs/session-kind-behaviours.md`);
- each new tool, outlet, harness event or route has a row in the audience matrix (`docs/audience-matrix.md`);
- state it writes durably has a scenario in the harness for that store, or a new harness slice if none exists (`docs/*-invariants.md`);
- behaviour it takes from the Claude CLI or SDK is covered by a probe against the real one, not by a belief written into a fake (`docs/cli-contract.md`);
- each new test has been seen to fail: the PR names the line it broke to check;
- a fresh reviewer has tried to break it, when the change is hard to undo (privacy, a migration, anything that deletes).

The meta tests behind the journey table and the matrix make the first two points fail in CI and not depend on memory.

A fix says where its defect came from, in the `Origin:` line the PR template asks for, so escapes can be counted and not reconstructed by blame.

## What a PR weakens, and why

CI's `static` job compares the PR with its target branch (`npm run tests:weakened -- --base origin/main` does the same locally) and lists, in the job summary, each of these kinds:

- **deleted test files**, and **removed tests**: a test title in no test file any more. A test moved to another file is not removed; a reworded one is paired with its new title.
- **skips**: `.skip`, `.todo`, `skipIf`/`runIf`, `x`-prefixed, a test with no body, a test's own `skip()`, a new entry in `tests/e2e/quarantine.json`, a vitest `exclude` added or `include` taken away.
- **assertions**: a test that kept its title (or was reworded) with fewer `expect`/`assert` calls written in it.
- **fixtures**: a file under `tests/fixtures/` or a snapshot that lost or changed lines.
- **baselines**: a one-way number moved the wrong way: `eslint-suppressions.json` (except a new rule's starting list), the coverage floor, a lint rule's limit (complexity, file and function length), the audience matrix's declared-only count, the quarantine's limits, the root AGENTS.md size, a `PINNED`/`KNOWN`/`MISSES`/`KNOWN_OPEN` list in the probe and gate suites, a harness finding newly pinned.
- **lint**: a rule turned off or down to `warn`, a new `eslint-disable`, `@ts-ignore` or coverage-ignore comment.
- **guard**: the guard's own files or the CI workflows changed.

A PR states a reason for each kind it shows, in its description, under the heading `## Tests weakened`, one line per kind: `- removed tests: <why>`. The step fails for a kind with none; with one, the finding is listed with the reason beside it. A push to `main`, and a Dependabot PR, are reported and never fail. The description is read when the run starts, so edit it and push again.

The rules a PR is judged by are the target branch's: CI runs that branch's copy of the guard. The paths in `scripts/weakened-tests/hard-to-undo.json` (privacy and the sandbox, migrations, what deletes or rewrites data, admission, credentials, the guard) put "Needs a person's review" at the top of the summary and the label `needs-human-review` on the PR (`.github/workflows/needs-review.yml`, which runs no code from the PR). That never fails a check.

## What to keep

- The crash, fault and interleaving harnesses, their invariant documents and their pinned findings.
- Assertions on outcomes, not on calls.
- The real-CLI and OpenCode contract tests on every PR.
- Word-for-word pins of what Tomo sends: session options, the tool list, reply blocks.
- Architecture rules held by lint, dependency-cruiser and meta tests.
- A CI run of about ten minutes.
- A fresh reviewer, with its own mutants, before a risky PR.

## The merge gate

- **`main` requires checks to pass, on a branch that is up to date.** A check is required only once it does not flake; one that flakes is fixed or quarantined first (`docs/flaky-tests.md`), because a required check that flakes blocks honest merges.
- **The macOS workflow and the quarantine job are never required.** The macOS workflow starts only for some paths, and a required check that never starts leaves a PR waiting for good.
- **"Up to date" is kept on.** A PR that was green on a stale base can turn `main` red, and every PR after it. The cost is that each merge makes the other open PRs stale: update the branch, wait for a run, merge.
- **When `main` is red, the next merge is its fix** and nothing else merges first.

## Differential testing

Not a standing system: there is no second implementation and no traffic to shadow. It stays available for a high-risk refactor, in this form:

- the code before the change is the oracle, run in the same process as the code after it;
- inputs are generated (the harnesses' scenario enumerations, a property generator) or are recorded traces (SDK stream recordings, transcripts with private text removed);
- outputs are compared after normalising what may differ (ids, times);
- each intended difference is listed with its reason, and anything else fails.

The comparison is deleted when the refactor has landed and its invariants are in a harness.

## Not adopted

- **Hiding tests from agents.** It hurts honest work. The guard belongs in CI.
- **A retry to make a failing test pass.** The cause is fixed, or the test is quarantined with its reason.
- **Tests against real Telegram or real iMessage in CI.** They need credentials and would flake. Faithful fakes, and a probe by hand when a fake is in doubt.
- **Mutation testing of the whole repository.** Changed lines only.
- **A higher coverage floor as a goal.** The floor that exists stays, as a backstop. Coverage percentage and test count are not measures of this goal.
