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

- **deleted test files**, and **removed tests**: a test title in no test file any more. A test moved to another file that the same CI run reads is not removed, and keeps its skip and assertion checks; one moved where no CI run reads it (`tests/perf/`, a subfolder of `tests/e2e/`) is. A reworded title is paired with its new one.
- **skips**: `.skip`, `.todo`, `.fails`, `skipIf`/`runIf`, `x`-prefixed, `{ skip: true }` and the like in a test's options, a test with no body, a test's own `skip()`, a new entry in `tests/e2e/quarantine.json`, a vitest `exclude` added or `include` taken away.
- **assertions**: a test that kept its title, or was reworded or moved, with fewer `expect`/`assert` calls written in it.
- **fixtures**: a file under `tests/fixtures/` or a snapshot that lost or changed lines.
- **baselines**: a one-way number moved the wrong way: `eslint-suppressions.json` (except a new rule's starting list), the coverage floor, a lint rule's limit (complexity, file and function length), the audience matrix's declared-only count, the quarantine's limits, the root AGENTS.md size, a `PINNED`/`KNOWN`/`MISSES`/`KNOWN_OPEN` list in the probe and gate suites, a harness finding newly pinned.
- **lint**: a rule turned off or down to `warn`; a new `ignores` entry in `eslint.config.js`, or a new `files` entry in a block that turns a rule off or to `warn`; a new `eslint-disable`, `@ts-ignore`, `@ts-expect-error` or coverage-ignore comment.
- **guard**: the guard's own files, a workflow, `knip.jsonc`, `.dependency-cruiser.mjs`, or the `test`, `test:coverage`, `lint`, `typecheck:tests`, `deadcode` or `deps:check` script changed.

A PR states a reason for each kind it shows, in its description, under the heading `## Tests weakened`, one line per kind: `- removed tests: <why>`. A bare "yes", "ok" or "done" is no reason. The step fails for a kind with none; with one, the finding is listed with the reason beside it. A push to `main`, and a Dependabot PR, are reported and never fail. The description is read from the event that started the run: after editing it, push again, or close and reopen the PR. A re-run of the job reads the old description.

What it holds, and what it does not: CI runs the target branch's copy of the script, so a PR cannot change the rules by editing them. But on a pull request the workflow file itself comes from the PR, which can skip or delete the step (the guard reports a changed workflow only while it still runs), and the steps before it already run the PR's code. The guard makes a weakening visible and costs its author one line to explain; the control is the person who reads the summary and the reasons.

The paths in `scripts/weakened-tests/hard-to-undo.json` (privacy and the sandbox, migrations, what deletes or rewrites data, admission, credentials, CI and the guard) put "Needs a person's review" at the top of the summary and the label `needs-human-review` on the PR (`.github/workflows/needs-review.yml`, which runs no code from the PR). The label must exist in the repository; when it cannot be applied the step warns. Neither ever fails a check.

## The web API's contract with clients outside this repository

Tomo for iOS decodes the web API's responses with models of its own, released on its own schedule. `tests/fixtures/web-api-shapes.json` is the contract with it: the shape of each response and event it reads (field names, JSON types, whether a field can be absent, the closed sets of values the code declares), taken by `tests/web-api-shapes.test.ts` from real responses of the web process's handlers over a seeded home, never from the types. Only routes and events such a client uses are in it; a route only the browser UI here uses is not.

- **An additive change** (a new route, event type or field, a new value of a closed set) regenerates the file: `npm run api:shapes -- --update`. The client ignores what it does not know. The file only gains lines.
- **A breaking change** (a field removed or renamed, a type changed, a field that could be absent and now cannot or the reverse, a value of a closed set removed) waits for a client release that no longer needs the old shape. Then the change adds `{ "path": "<endpoint> <path>", "reason": "<the client release that no longer needs it>" }` to the file's `breaking` list (the path covers everything under it) and regenerates; the update records the lines it allowed under that entry. Until then the test fails, and the update refuses to write it.
- A change to the file that removes or changes lines is a `fixtures` finding of the weakened-tests guard, and labels the pull request `needs-human-review`.
- `npm run api:shapes -- --out <dir>` writes every recorded response and the shapes, for a client's own tests to decode.

A field the test's seeded home never produces is not in the file and not protected: a new response field that only some state produces needs that state in the seed.

## Mutants on changed lines

CI's `mutants` job breaks the lines a pull request wrote in `src/**/*.ts`, one small break at a time (a condition negated, a boundary moved, a guard or a call removed, an `await` dropped, a literal changed), and runs the tests that reach each line, from the nearest test files. `npm run mutants -- --base origin/main` does the same locally; `scripts/mutants.mjs` says how. The same change always gets the same mutants: at most 40, spread over the changed files, conditions and boundaries first.

The job summary lists each break no test noticed:

- **survived**: the tests it ran that reach the line all passed with the break in it (from at most four test files, the nearest; the summary names how many farther ones also reach it);
- **no test reached the line**: none of the test files nearest the change ran it.

Each one asks the author: nothing fails if this condition is inverted; is that intended? The pull request answers each with a test that fails on the break, or with one line in its description saying why the break changes nothing (an equivalent mutant: the value is read nowhere, or the two sides of a comparison are never equal).

The job is advisory: it fails no check, and `ci passed` does not wait for it. It does not see a test that runs the code in another process (the CLI binary, a spawned daemon) or reads it as text, nor anything outside `src/`.

## Historical bug replay

Past defects put back into today's code, to measure whether today's tests would catch them. `npm run replay -- --all --out <dir>` replays every case in `tests/fixtures/bug-replay/cases.json`; `--case <PR>` replays one. It runs by hand, never on a pull request: a full run takes hours. `scripts/bug-replay.mjs` says how.

Each case names the commit that fixed a defect. In a scratch clone of HEAD, the replay puts the defect back: `<commit>.patch` from the folder `--patches` names when there is one, otherwise the fix's change to `src/` and `web/src/` reversed. Tests are never touched. It runs the test files the fix added or changed, the nearest test files by import, and every standing check (the harnesses, the model tests, the journeys, the adapter points and restart sequences, the audience matrix, the CLI contract, the API shapes) that reaches the changed code by import, once with no defect and once with it. Two verdicts:

- **Recurrence:** a test fails with the defect back. Every case should; one that does not has no regression test that holds, and is owed one.
- **Class:** a test fails other than the fix's own (a file it changed runs as it was before the fix). This says whether a systematic check catches the kind of defect, not only the instance. It is the number the checks above are meant to raise.

A case is `stale` when its patch no longer applies to today's code, and `not expressible` when the patch applies but does not type-check: the code has changed shape. Neither is counted as caught. The patches are not in this repository: they go stale as the code moves, and are kept beside the results of the runs. A stale case worth keeping gets a hand-written patch: the smallest change to today's `src/` or `web/src/` that brings the defect's behaviour back, written from the fix and not from the tests (a patch shaped to make the tests fail measures nothing).

When a fix for an escaped defect merges, add its case: the PR number, the commit on `main`, and the PR's title. A fix that a PR made in several commits names the one commit that fixed this defect, with a `part` letter.

## The release path

`npm run smoke:install` (CI's `install-smoke` job, `scripts/install-smoke.mjs`) packs the package, extracts the tarball into a fresh prefix and installs the production dependencies the lockfile pins. It then checks, against the installed package:

- every file git tracks under `defaults/`, `contrib/` and `native/`, and every file of the built web UI, is there;
- every import in `dist/` with a literal specifier, static or dynamic, resolves inside the installed tree (a runtime dependency left in devDependencies fails here, even in a module loaded only later; a computed `import(name)` is not seen);
- `bin` names a file in the package that starts with a node shebang.

It runs the installed `tomo` with a throwaway home: `--version`, `--help`, `status`, `doctor` and `db check`, then `tomo start` with the web UI as the only channel until the daemon reports itself running, with the owner's session made, the database at the latest schema, the web page, every file it links to and the bootstrap API served (which names the room page only when the web process could read it), and the workspace defaults and bundled skills copied; then `tomo stop`, after which nothing it started is still running. With the built web UI taken out of the installed package it starts once more: the start succeeds, and the startup report, `web-status.json`, `tomo start` and `tomo doctor` all say the web UI is not reachable and why. It does the same start on the data directory 0.15 left (cron jobs, pending notes and the inbox in their files, the owner in the `identities` form, a retired key) and the one 0.16 left (the database at schema version 3, the inbox in its file): each must migrate, import, keep its rows and start. It cannot reach a turn: there is no login and no model. Run with `--fresh`, it installs with `npm install -g`, resolving dependencies from the registry as a user does; that mode is not part of the pull request checks, since an upstream release can turn it red.

Extend it when a change:

- makes the installed Tomo read a new file or folder from the package outside `dist/`, `defaults/`, `contrib/` and `native/`: add it to the files checked;
- moves a store out of a file, or adds a migration that converts rows rather than only adding tables: put the old shape in the old data directory of the release that wrote it, and assert it arrives;
- retires a config key or changes how an old form is read: put the old form in an old config.

## What to keep

- The crash, fault and interleaving harnesses, their invariant documents and their pinned findings.
- Assertions on outcomes, not on calls.
- The real-CLI and OpenCode contract tests on every PR.
- The install smoke test on every PR: the packed tarball installed and started.
- Word-for-word pins of what Tomo sends: session options, the tool list, reply blocks.
- Architecture rules held by lint, dependency-cruiser and meta tests.
- A CI run of about ten minutes.
- A fresh reviewer, with its own mutants, before a risky PR.

## The merge gate

Edits confined to existing prose files listed in `scripts/ci-scope.mjs` run the static checks,
including the weakened-tests guard, and still report `ci passed`. Keep documents read by tests
(such as configuration, journey tables and the CLI contract) off that list. A rename, deletion,
mode change, new file or mixed diff runs the full suite. A PR compares the merge tree to its base.
A push to main also needs a green push run for its immediate parent, since a pending run can be
displaced by another merge. An unknown base or unavailable run history means full CI. Releases
always run the full suite.

- **`main` requires checks to pass, on a branch that is up to date.** A check is required only once it does not flake; one that flakes is fixed or quarantined first (`docs/flaky-tests.md`), because a required check that flakes blocks honest merges.
- **The macOS workflow and the quarantine job are never required.** The macOS workflow starts only for some paths, and a required check that never starts leaves a PR waiting for good.
- **"Up to date" is kept on.** A PR that was green on a stale base can turn `main` red, and every PR after it. The cost is that each merge makes the other open PRs stale: update the branch, wait for a run, merge.
- **When `main` is red, the next merge is its fix** and nothing else merges first.
- **Not every commit on `main` has a CI run of its own.** A run on `main` that has started finishes; of the merges that land while it runs, only the newest gets a run, and the ones between show as cancelled. Whether a commit is green on `main`, before a release or when looking for what broke it, is read from the newest finished run that contains it. A release does not rest on that reading: `publish.yml` runs the whole of CI on the commit the release names.

## The nightly deep run

A pull request's CI runs a sample of the expensive checks. `.github/workflows/nightly.yml` runs the deep versions once a night on `main`, and by hand (`workflow_dispatch`). It never runs on a pull request and is never a required check.

- **Harnesses at depth**: every turn ordering (`TURN_LIMIT=8000`), ingress crashes with a second kill in each recovery (`INGRESS_CRASH_DEPTH=2`), the channel adapters' kill points in every scenario with a second kill in each recovery (`ADAPTER_CRASH_DEPTH=2`), 1000 restart sequences on a new seed each night (`RESTART_SEQ_SEED` is the run number), three overlapping Stops (`TRACKER_MODEL_STOPS=3`), and the model tests at 3000 runs on a new seed each night (`FC_SEED` is the run number).
- **The unit suite five times**: in `Asia/Kolkata` (+5:30), `Pacific/Kiritimati` (+14) and `Pacific/Pago_Pago` (−11), and twice in UTC, on Node 24 and 26. The schedule puts both date-line zones on another date than UTC. A test passes in any zone: a time it shows in local time is built in local time (`new Date(y, m, d, h)`), or the job or the call is given its zone.
- **The browser tests slowed down**: all of them at `TOMO_E2E_CPU_SLOWDOWN=4`, the quarantine skipped as in the blocking jobs.
- **The chat's browser tests on WebKit**: the files written for both engines, whose header says `CHAT_MOTION_BROWSER=webkit` or `MESSAGE_MENU_BROWSER=webkit` runs them. A file joins the job's list when it is written to pass on both.
- **The install with today's dependencies**: `npm run smoke:install -- --fresh`, which installs the tarball with `npm install -g` as a user does, resolving dependency ranges from the registry. A dependency's new release that breaks the install shows here and fails no pull request.

When a night is red, the workflow opens the issue "Nightly deep run failed", or comments on the one still open, with the run and its failed jobs. A red night is a defect or a flake on `main`, and is handled as one: reproduce it with the step's own variables (a failure prints its seed), then fix the code or the test, or quarantine a browser test with its reason (`docs/flaky-tests.md`). Nothing is taken out of the nightly to turn it green. Close the issue when a night is green again.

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
