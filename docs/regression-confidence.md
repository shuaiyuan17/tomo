# Regression confidence

The goal: a merged PR does not break what worked, and a new feature's defects are caught before it merges, even when a coding agent makes a large change on its own. More tests and higher coverage count only as far as they serve that.

This file is the plan and its state. A session that picks this work up reads it first, then updates the status column and the measures when something lands.

The evidence behind it is two snapshots taken on 2026-12-26 at `b6269ec8`:

- [`regression-confidence/audit-2026-12-current-state.md`](regression-confidence/audit-2026-12-current-state.md): what the tests and gates did on that day, measured.
- [`regression-confidence/audit-2026-12-escaped-bugs.md`](regression-confidence/audit-2026-12-escaped-bugs.md): 65 product defects fixed in PRs #797 to #1273, each with why the tests did not catch it. It is also the first historical bug set (see Measures).

The snapshots are records of that day and are not kept up to date. This file is.

## Where confidence stands

- **High inside the harnessed core.** Turn dispatch, ingress and recovery, transcript rewrites and the stores are killed or faulted at every durable write point, and their checkers are tested on the raising and the non-raising side (`docs/*-invariants.md`).
- **Low at the edges of what the tests simulate:** the real Claude CLI and SDK, the channel adapters, a real browser other than Chromium, macOS, and the installed package.
- **The merge gate does not hold by itself.** `main` is protected (changes go through a PR, administrators included, no force push) and "require branches to be up to date" is on, and when this audit was written the list of required checks was empty, so neither a red check nor a stale branch stopped a merge. Four checks are required since 2026-12-26 (item 1). No ruleset, no required review.

## What the escaped bugs say

Of 65 classified product defects in about 420 merged PRs:

| Kind | n |
|---|---|
| There since the feature was written, in a path nobody exercised | 45 |
| In code under two weeks old | 8 |
| An earlier fix that was incomplete | 5 |
| Working behaviour broken by a later Tomo PR | 4 |
| Working behaviour broken by the Claude CLI or SDK changing | 3 |

| Why no test failed | n |
|---|---|
| A fake did not model the real CLI or SDK, or it changed | 15 |
| Only the happy path was tested: no crash, restart or interleaving | 15 |
| An audience or privacy rule with no check across every path | 9 |
| The behaviour was never decided, so nothing asserted it | 8 |
| A seam between two components | 5 |
| Real-browser behaviour | 4 |
| Other (a pinned wrong belief, a fix for one call site, packaging) | 9 |

The owner found 21 of the 65 in real use, 8 of them in the web UI and the channels.

A second, independent sample of 19 of the fixes, attributed by `git blame`, put regressions nearer 15% than 11%, and found 6 of the 19 were defects in a feature merged 0 to 11 days earlier. Commit messages almost never say which PR introduced a defect, so reading messages alone undercounts regressions. Either way the larger group is the same: **a feature merges with paths nobody ran**, per session kind and per outlet. That is the fear about large changes in another form, and it is why items 5 and 6 rank where they do.

Two cautions on reading these. The window was 20 days of deliberate bug hunting, so the proportions describe that period. And every row is a defect that escaped, so "no regression was caught on the PR that introduced it" is true by selection and is not a measure of the gate.

## What to keep

- The four crash, fault and interleaving harnesses, their invariant documents and their pinned findings.
- Assertions on outcomes: 88% strong matchers in a random sample of 30 files.
- The real-CLI and OpenCode contract tests on every PR.
- Word-for-word pins of what Tomo sends: session options, the tool list, reply blocks.
- Architecture rules held by lint, dependency-cruiser and meta tests.
- A CI run of about ten minutes.
- A fresh reviewer, with its own mutants, before a risky PR.

## Roadmap

Status: `open`, `started`, `done`, or `owner` (only the repository's admin can do it).

| # | Change | Why | Status |
|---|---|---|---|
| 1 | Require the `ci passed` check on `main` | Nothing was required to merge | `started`: four checks required since 2026-12-26; left: the switch to `ci passed`, which is the `owner`'s, see below |
| 2 | Browser tests whose red means a defect: root causes fixed, a rule against new bare waits, a short quarantine list | 7 of 11 failures on `main` in ten days were flakes; a required check must be trustworthy | `done`: `docs/flaky-tests.md` |
| 3 | A real-CLI probe suite that runs when the SDK version changes | 15 defects and 3 of the 7 regressions came from the CLI or SDK | `started`: probes, fake parity, prose corpus and bump check in `npm test` (`docs/cli-contract.md`); left: the inventory's unprobed rows, the manual probes it lists, and moving the rest of the prose parsing to the typed fields (the error class of a 429, a 529 and a 5xx reads them now) |
| 3a | The SDK's exact pin held by a test (`tests/agent-sdk-pin.test.ts`) | The rule was a comment, and an install wrote a caret range the next day | `done` |
| 4 | A CI report of deleted tests, new skips, rewritten fixtures, a lowered floor or grown suppressions, each needing a stated reason; and a label, set from the paths a PR touches (privacy, migrations, deleting data), that marks it as needing a person's review | Nothing compares a PR's tests with its base; "review what is hard to undo" has no mechanism | `open` |
| 5 | Channel journeys: a fake Bot API and a fake `chat.db` wired to the real agent, with a journey table | Telegram and iMessage are never tested end to end | `done`: `docs/channel-journeys.md` |
| 6 | An audience matrix over every tool, outlet and private source, and a behaviour table per session kind, each with a meta test that fails on a missing row | 9 privacy defects fixed one path at a time; 8 behaviours never decided | `done`: `docs/audience-matrix.md`, `docs/session-kind-behaviours.md` |
| 7 | Nightly deep runs: every turn ordering, crash depth 2, a shifted clock and zone, the chat browser tests on WebKit, and a macOS run that takes every platform-gated test file (today it takes only files that use `sandboxRunsHere`) and that someone is told about when it is red | CI runs 240 of 8,000 orderings and Chromium only; some macOS-only tests run in no job, and the macOS runs are red so often that red is not read | `open` |
| 8 | An install smoke test: pack, install, start, upgrade an old data directory | The release path is not exercised | `open` |
| 9 | Mutation testing on changed lines only, capped, as a comment on the PR | Hand-run mutants are not repeatable | `open` |
| 10 | Review recall measured on the historical bug set, and the review rules tuned from it | Reviews find bugs mostly after merge | `open` |
| 11 | The web API's response shapes checked against the fixtures the iOS client's tests are recorded from | A change to a response breaks the app only on the owner's phone | `open` |

Order: 1 and 2 first, because every other check is advice until the gate holds; then 5 and 6, where the owner finds the most bugs; then 3.

### New features, not only regressions

Most escapes were defects in a feature as it was written. So a PR that adds or changes behaviour is not done until:

- its journey has a row in the journey table, per channel and per session kind, or an explicit "not applicable" with the reason (items 5 and 6);
- each new tool, outlet, harness event or route has a row in the audience matrix (item 6);
- state it writes durably has a scenario in the harness for that store, or a new harness slice if none exists;
- behaviour it takes from the Claude CLI or SDK is covered by a probe against the real one, not by a belief written into a fake (item 3);
- each new test has been seen to fail: the PR names the line it broke to check;
- a fresh reviewer has tried to break it, when the change is hard to undo (privacy, a migration, anything that deletes).

The meta tests in items 5 and 6 are what make the first two points fail in CI and not depend on memory.

### Item 1: the merge gate

Read on 2026-12-26: `main` is protected; a change needs a PR, administrators included; force pushes are refused; "require branches to be up to date" is on; `required_status_checks.contexts` holds `static`, `test (24)`, `test (26)` and `opencode contract (ubuntu-latest)`, for administrators too (it was empty that morning); no ruleset; no required approval; the repository is owned by a personal account, so no merge queue.

In two steps, because a required check that flakes blocks honest merges:

1. **Done on 2026-12-26: `static`, `test (24)`, `test (26)` and `opencode contract (ubuntu-latest)` are required.** These do not flake.
2. **Item 2 has landed: once the browser shards have stayed green on `main` for a few days, require `ci passed` instead.** It is the last job of `ci.yml` and passes only when those four and every browser shard passed. Naming one check keeps the gate valid when a shard is added or renamed.

- **The macOS workflow is never required.** It starts only for some paths, and a required check that never starts leaves a PR waiting for good.
- **"Up to date" starts to bite once a check is named.** Every merge then makes every other open PR stale: update the branch, wait for a full run (16 jobs; a free account runs 20 at once, so about one PR is in CI at a time), merge. For one orchestrator merging in turn this is what it does already. For several agents merging side by side it is queueing. It is kept on, because the failure it prevents is the one this plan exists for: #1201 was green on a stale base, merged, turned `main` red, and three PRs went red after it. If the wait hurts, the measure "green PR, red `main`" and the merge wait say whether to turn it off; an organization-owned repository would get a merge queue.
- **When `main` is red, the next merge is its fix** and nothing else merges first.

### Differential testing

Not a standing system: there is no second implementation and no traffic to shadow. It stays available for a high-risk refactor, in this form:

- the code before the change is the oracle, run in the same process as the code after it;
- inputs are generated (the harnesses' scenario enumerations, a property generator) or are recorded traces (SDK stream recordings, transcripts with private text removed);
- outputs are compared after normalising what may differ (ids, times);
- each intended difference is listed with its reason, and anything else fails.

The comparison is deleted when the refactor has landed and its invariants are in a harness.

## Measures

Updated when a batch of work lands, with the date.

| Measure | How it is counted | 2026-12-26 |
|---|---|---|
| Escaped regressions per 100 merged PRs | Fix PRs whose defect was working behaviour broken by an earlier PR or by a dependency change, attributed to the PR that broke it, over PRs merged in the window. From now on a fix PR says its origin in one line (the PR template), so this is counted and not reconstructed by blame | 1.7 (7 in about 420): 1.0 from Tomo PRs, 0.7 from the CLI or SDK. A floor: only those found so far, and a second sample suggests about half as many again |
| Escaped defects per 100 merged PRs | All classified product defects over PRs merged | 15.5 (65 in about 420) |
| Share of escapes the owner found in real use | From the same classification | 32% (21 of 65) |
| Historical bug replay | See below | not built |
| Review recall on the historical set | The review run on each introducing PR as it was at merge time; share of known defects it reports | not measured |
| Green PR, red `main` | Runs on `main` that fail for a reason other than a flake | 1 in about 400 merges |
| Flake rate | Failures on `main` that pass on rerun, per 100 runs | 3.5 (7 in 200) |
| Declared-only cells in the audience matrix | Cells stated and not checked against the real wiring | 265 of 1,752 that apply (1,487 checked); held exactly by a test |
| Journeys covered end to end | Cells of the journey table that name a test | 41 journeys: Telegram 36, iMessage 34, web 10 with 8 not covered |

Coverage percentage and test count are not measures here.

### Historical bug replay

The set is the defects in the escaped-bugs snapshot whose introducing change is confirmed. For each one, the defect is put back on today's `main` as a patch (the fix's change to `src/` reversed), and two things are recorded:

- **Recurrence:** the suite fails. This should be every one; where it is not, the fix has no regression test that holds.
- **Class:** the suite still fails with the fix's own tests removed. This says whether a systematic check (a harness invariant, a journey, the matrix, a probe) catches the kind of defect, and not only the one instance. This is the number the roadmap is meant to raise.

A replay patch that no longer applies is rewritten or dropped with a note; the set grows as new escapes are classified. The replay runs by hand or nightly, never on a PR.

## Not adopted

- **Shadow testing as a standing system.** It needs a second implementation and traffic.
- **TLA+ or Lean.** The exhaustive ordering harness covers the turn path against the real code.
- **A planner, generator and evaluator harness.** Its own authors report many times the cost and an evaluator that stayed lenient.
- **A hook that runs the full suite when an agent stops.** The suite is too slow for that; a fast subset at most.
- **Hiding tests from agents.** It hurts honest work. The guard belongs in CI (item 4).
- **Mutation testing of the whole repository.** Changed lines only.
- **Human review of every PR.** One owner, about twenty merges a day. Review what is hard to undo.
- **Tests against real Telegram or real iMessage in CI.** They need credentials and would flake. Faithful fakes, and a probe by hand when a fake is in doubt.
- **A higher coverage floor as a goal.** The floor that exists stays, as a backstop.

## Sources read for the audit

Addy Osmani, "Testing for coding agents", "Agentic verification" and "How to hand Claude Code bigger work"; Anthropic, "Migrating our Messages API to Rust", "Finding bugs with Claude and property-based testing", "Harness design for long-running application development", "Effective harnesses for long-running agents" and "Demystifying evals for AI agents"; Claude, "Building verification loops in Claude Code with skills" and the `/eval-builder` changelog entry; ImpossibleBench (arXiv 2510.20270); Petrović and others, "Practical mutation testing at scale" (arXiv 2102.11378); Jepsen on TigerBeetle 0.16.11; the fast-check documentation on model-based testing.
