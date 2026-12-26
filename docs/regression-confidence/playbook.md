# Playbook: raising regression confidence in an agent-written codebase

What was done on Tomo, in the order it was done, written so the same practice can be run on another codebase. [`../regression-confidence.md`](../regression-confidence.md) is Tomo's plan and its state; this file is the method and the log. Add to the log when a step lands, and to the lessons when something goes wrong.

It fits a codebase with these traits: a long-running process that keeps durable state; one or more agent SDKs or CLIs underneath it that change on their own schedule; several front doors (chat channels, a web UI, an API); most changes written by coding agents, many merges a day, little human review.

## The method

### 1. Audit before building, read-only

Three investigations, run side by side, each returning evidence and not opinion:

1. **What the outside world recommends**, read from the primary sources. Record what each source measured, at what scale, and what its authors say did not work. A source that cannot be opened is reported as unread, never rebuilt from its title.
2. **What the tests and gates do today, measured.** The questions that found the most:
   - What must pass to merge? Read the branch protection settings themselves; do not infer them from habit.
   - Which suites are skipped or gated by an environment variable, and does any CI job run each one?
   - For each user journey, what is the highest level of test that covers it, and what is fake at each boundary? Is each fake ever compared with the real thing?
   - What stops a PR from deleting a test, loosening an assertion, rewriting a pinned fixture, lowering a floor?
   - How often does `main` go red, and how often is it a flake?
3. **Why the tests missed the bugs already fixed.** Take the last few hundred merged PRs, pick out fixes of shipped defects, and for each: how it was found, the change that introduced it, which tests existed then and exactly why none failed, and the cheapest check that would have caught it. Give each one primary cause from a fixed list (below). Separate working behaviour that a later change broke from defects present since the feature was written: they need different remedies.

The third is the one that sets priorities. On Tomo it showed that regressions were rare and that most escapes were old defects in paths nobody exercised, which moved the plan from "protect what works" towards "exercise what never ran".

Causes used for classifying an escape:

| Cause | Remedy that addresses the class |
|---|---|
| A fake did not model the real dependency, or the dependency changed | Probes against the real dependency, run when its version changes |
| Only the happy path tested: no crash, restart, fault or interleaving | A harness that enumerates every durable write point (step 3) |
| An audience or permission rule with no check across every path | One enumerated matrix with a meta test for missing rows |
| Behaviour never decided | A behaviour table per kind of session or tenant; undecided cells are questions for the owner |
| A seam between two components | Round trips: what one side writes, the other reads |
| Real-browser or real-platform behaviour | A leg on the other browser or OS, nightly if not per PR |
| A test pinned a wrong belief | A pin that says "allowed" cites a probe of the real thing |
| A fix for one call site | The fix lists every sibling path, or removes the broken one |
| Packaging and upgrade | An install smoke test |
| Time, zone, machine speed in the tests | Fixed clocks far from the real date; a run with a shifted clock and zone |

### 2. Fix the gate before adding checks

A check that is not required is advice. In order:

- one aggregate CI job that passes only when every other job passed, so the gate names one check and survives renamed shards;
- flaky tests fixed at the cause or quarantined on a short, capped list, so red means a defect;
- then the check is made required, for administrators too.

Whether to require an up-to-date branch depends on throughput. Without a merge queue it makes every merge invalidate every open PR. Count the jobs per run against the account's concurrency limit before turning it on.

### 3. A harness per stateful subsystem

The pattern that found the most defects, one subsystem at a time (on Tomo: turn dispatch, ingress and recovery, transcript rewrites, the stores):

- **Enumerate, do not sample.** List every durable write point of every scenario. At each one: kill before, kill after, or fail it (disk full, I/O error, permission, the database's own error codes).
- **Run the real recovery** after each, on the real filesystem and the real database behind a thin seam.
- **A checker names each violation with a stable code**, and every code is tested on the side that raises it and the side that does not.
- **Interleave a second process** deterministically where two processes share the files.
- **Pin each finding as current behaviour** through a helper, so a later fix flips the pin and the fix PR is small.
- **Write the invariants down**: the invariants, the write points, findings ranked by severity and likelihood with the exact conditions that reach each, the trade-offs as questions with a recommendation, and what is not covered.
- **The harness PR changes no production code.** Fixes follow in their own PRs, each decision that changes what a user sees taken by the owner.

### 4. Probe the real dependency before designing against it

When a design rests on how the underlying CLI or SDK behaves, find out first: a small script against the real one, in a throwaway directory, on the cheapest model, with a cap on turns. On Tomo a probe of what a resumed CLI sees after a kill overturned the first design (the note had to list tool calls from the stream, because the transcript can be missing a result the stream delivered). Record the versions probed.

For a platform over several harness SDKs this step is per SDK: the same probe questions asked of each, the answers kept as a table, and rerun when any pin changes.

### 5. Every risky PR gets a reviewer that did not write it

- A fresh agent with no stake, told to decide "merge" or "must fix first", not to confirm.
- It works in a scratch copy, writes its own mutants, and separates what it ran from what it read.
- The brief names the dangerous direction for this change (for example: "can the note ever say a call completed when it did not?").
- Its findings go back to the author as a fix round; the orchestrator reads the production diff itself before pushing.

On Tomo this review found must-fix items on most risky PRs, including a privacy hole and a way for tool output to forge harness text.

### 6. Enumerated tables with meta tests, for rules that span paths

For a rule that must hold on every path (who may see private data; what each kind of session may do; what each channel supports): a data table with one row per path and one column per audience or kind, each cell checked against the real wiring, and a meta test that fails when a new tool, outlet, route or kind has no row. This turns "remember to check the new path" into a failing build, and it is what catches a new feature's omissions before merge.

### 7. Measure with rates that do not select on the outcome

- Escaped regressions per 100 merged PRs, attributed to the PR that broke the behaviour.
- Historical bug replay: put each known defect back on today's code; record whether the suite fails, and whether it still fails with the fix's own tests removed. The second number says whether the class is covered.
- Review recall on the same historical set.
- Flake rate on `main`.
- Not coverage percentage, not test count. Not "how many of the escaped bugs were caught before merge": that is zero by construction.

## Working with agents on this

- **Briefs carry the why, the evidence, the dangerous direction, the rules of the repository, and the form of the report.** An agent told only what to build reports that it built it.
- **Two or three agents at a time** on one machine; one full test run at a time, behind a lock directory every agent takes and releases.
- **Each agent in its own worktree, committing and not pushing.** The orchestrator merges the base branch, reads the diff, pushes, waits for CI, merges. Never a shared stash.
- **Every new test is seen to fail**: the author names the production line it broke to check, and reports the mutants that survived.
- **Reports are claims.** Check the ones a decision rests on against the code before acting; an author and a reviewer can both be wrong in different directions.
- **Decisions that change what the owner sees go to the owner** with a recommendation; everything else proceeds on the recommendation.

## Lessons paid for

| What happened | Rule taken from it |
|---|---|
| A harness's fixed start time sat six hours ahead of the real clock; a leaked real clock went unnoticed until those hours passed, and `main` was red for about an hour | Fake clocks start far from the real date; a harness proves it passes at several start times and in several zones |
| A fixture job scheduled for 09:00 made a test fail for thirteen minutes a day | No fixture depends on the hour; the base instant and zone are fixed |
| A test passed on Linux for the wrong reason and failed on macOS, where no CI job ran it | A platform-dependent assertion is asserted for what is true on each platform; some job runs every platform-gated test |
| A checker counted a pre-change snapshot as "not lost", hiding a real loss | Every checker code is tested both ways, and a reviewer attacks the checker itself |
| A finding was ranked the wrong way round (the safe direction rated as the dangerous one) | Findings state who is affected and in which direction, and are checked against the code before being reported |
| A "pinned exactly" rule lived in a comment and was broken the next day | A rule that matters has a test or a lint |
| Review reports were acted on before being checked | The orchestrator verifies the claim a decision rests on |
| Saved session files from a probe held account details | Probe output is treated as private and deleted after the findings are written |

## Applying it to another codebase

1. Run the three audits. Expect the gate and the fakes to be the first findings.
2. Write the plan into the repository with a status per item and the measures, so later sessions continue it.
3. Fix the gate.
4. Rank subsystems by where the owner finds bugs, and build the first harness there. Keep each harness PR free of production changes.
5. For each underlying SDK or CLI: a probe suite of the behaviours the code relies on, run when its version changes. Where several SDKs sit behind one interface, a parity table of the same journeys across them shows which behaviours are the platform's and which are one SDK's.
6. Build the enumerated tables for the rules that span paths.
7. Start measuring from the first classified escapes, and replay them.

What to leave out depends on the codebase; Tomo's list and its reasons are in the plan. A codebase with a second implementation or real traffic can use shadow comparison, which Tomo cannot.

## Log

| Date | Step | Result |
|---|---|---|
| 2026-12 | Turn-path harness and invariants (#1220) | Seven violations pinned, fixed in follow-ups |
| 2026-12-26 | Ingress and recovery harness (#1256), fixes (#1257), wake turn after restart (#1260) | Nine findings; a privacy hole found in review of the wake fix |
| 2026-12-26 | Clock leak in the ingress harness (#1259) | `main` red for about an hour; the clock rules above |
| 2026-12-26 | Transcript-rewrite harness (#1258) and fixes (#1261) | Seven findings |
| 2026-12-26 | Store harness for the registry, pause and summon files and cron (#1266) | Eight findings pinned, not yet fixed |
| 2026-12-26 | Three owner decisions from the harness trade-offs (#1268) | Notices and prune archiving |
| 2026-12-26 | Real-CLI probe, then the retry note after a CLI death (#1274) | Design changed by the probe; three must-fix items from review |
| 2026-12-26 | Read-only audit: sources, current state, escaped bugs | 65 defects classified; the gate found open |
| 2026-12-26 | Plan and snapshots in the repository, aggregate `ci passed` check (#1275) | Gate ready to be required |
| 2026-12-26 | Started: channel journeys, audience matrix and session-kind table, flaky browser tests | In progress |
