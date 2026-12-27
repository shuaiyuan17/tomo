# Tomo: current testing and verification strategy (factual map)

Audited snapshot: `origin/main` at `b6269ec8` (2026-12-26), extracted with `git archive` into
a scratch copy (the primary checkout was 3 commits behind).
Auditor: Claude Opus 5.5 (`claude-opus-5-5`). Read-only: no repo edits, no full local test run, no network beyond read-only `gh`.

Legend: **[M]** measured (command output, file, CI log). **[I]** inferred from reading code/docs, not executed.

---

## 0. Key numbers

| Metric | Value | Source |
|---|---|---|
| `src/` | 684 `.ts` files, 143,284 lines | [M] `find src` |
| `web/src` | 263 files, 33,462 lines | [M] |
| `tests/` | 255,796 lines (1.5x src+web) | [M] |
| Unit/integration test files (`tests/*.test.ts[x]`, flat dir) | 769 | [M] |
| Tests in CI `npm test` | 15,932 (15,597 pass, 330 skipped), 1 file wholly skipped | [M] CI run 52005610046, job `test (26)` |
| `expect(` calls in unit files | ~40,000 | [M] grep |
| Browser e2e (`tests/e2e/*.e2e.ts`, Playwright Chromium driven from vitest) | 46 files, ~432 tests in CI | [M] |
| OpenCode contract job | 7 files, 129 tests (6 skipped) | [M] CI log |
| Helpers | 60 files in `tests/helpers/`, 12,367 lines | [M] |
| Snapshot files | 23 `.snap` (29 files use snapshot matchers), plus 7 JSON pin/golden fixtures (largest: `private-memory-gate-golden.json` 813 KB, `session-options-pin.json` 310 KB) | [M] |
| Coverage (CI, Node 24, unit only) | stmts 87.51 / branches 83.01 / funcs 86.15 / lines 90.56 | [M] CI log |
| Coverage floor | 86 / 81 / 85 / 89, global only | [M] `vitest.config.ts` |
| CI wall time (green runs on main) | median 9.7 min, p90 12.3 min | [M] 189 green runs |
| Merge rate | 200 CI runs on main in 10 days (2026-12-17..26); 150 commits in 7 days; 120 merged PRs in 5.5 days | [M] `gh run list`, `git log`, `gh pr list` |
| CI failures on main (last 200) | 11 (5.5%) | [M] |
| PR reviews | 6 of 120 merged PRs had any review, none by a human; `reviewDecision` empty on all 120 | [M] |
| Required status checks | none (`required_status_checks.contexts: []`) | [M] `gh api .../branches/main` |

---

## 1. Inventory

### 1.1 Test kinds [M] (by file name and header; counts are files)

| Kind | Files | Examples |
|---|---|---|
| Crash / fault / interleaving harness and model tests | ~53 | `ingress-*` (21), `store-*` (9), `transcript-rewrite-*` (10), `turn-dispatch-*` (7), `subsessions-model`, `force-compact-stretch-model`, `cli-turn-tracker-model`, `agent-session-model`, `subsession-wakes`, `durable-rewrites`, `todo-store-{concurrency,durability}` |
| Two-sided checker tests (the checker itself is tested on good and bad traces) | 4 | `ingress-harness-checkers`, `store-checker`, `transcript-rewrite-checker`, `turn-harness-checkers` |
| Contract against real third-party code, in `npm test` | ~11 | `claude-cli-echo-contract` (real Claude CLI shipped by the pinned SDK, fake Messages API on localhost), `agent-sdk-internals-contract` (real SDK `query()`, stand-in CLI script), `lcm-chain-contract`, `force-compact`, `transcript-rewrite-force` (real SDK `getSessionMessages`), `mcp-sdk-defaults` (real `createSdkMcpServer`), `web-sdk-transcript-agreement`, `sdk-project-dir-agreement`, `sdk-informational`, `live-session-mcp-argv` |
| Contract, separate CI job | 7 | `opencode-{,plugin-,plugin-setup-,session-,login-,groups-,context-}contract` against the pinned `@opencode/sdk` 2.5.1 |
| Real CLI e2e (no browser) | 4 | `e2e/group-mcp`, `e2e/credential-hooks`, `e2e/subagent-audience`, `e2e/group-temp` (real CLI against a local fake Messages API) |
| Pin / golden / differential | 9 + 23 snapshots | `session-options-pin`, `internal-tools-pin`, `reply-block-pin`, `session-hook-args-pin`, `group-policy-pin`, `db-migrations-frozen`, `owner-migration-golden`, `provider-model-sites`, `tool-gate-hooks-parity`, `private-memory-gate-adversarial` (golden) |
| Architecture / meta (scan the source or enforce a repo rule) | ~10 | `session-keys-built`, `agents-md` (10 KB cap), `workspace-defaults`, `i18n-catalogs`, `i18n-typecheck`, `web-i18n*`, `child-env`, `web-breakpoints`, `db-migrations-frozen`, `memory-public-marks`; plus ESLint import rules and dependency-cruiser layer rules |
| Browser-component (happy-dom, in `npm test`) | 69 `.tsx` files, 51 files with `@vitest-environment` | `web-*.test.tsx` |
| Web unit total | 196 `web-*` files | |
| Real browser e2e | 46 | `tests/e2e/*.e2e.ts` |
| Perf / gallery (not tests, never in CI) | `tests/perf/*.perf.ts`, `tests/gallery/ui-gallery.gallery.ts` | |

Test doubles of the SDK [M]: **two** independent fakes. `tests/helpers/agent-mocks.ts` `sdkModuleMock` (queue-based, used by 136 files incl. 41 e2e files) and `tests/helpers/scripted-sdk.ts` `FakeQuery` (998 lines, gate-driven, used by 34 files). 174 files `vi.mock("@anthropic-ai/claude-agent-sdk")`. 374 files use `vi.mock` at all; most common targets: logger (233+42), config (187+42), SDK (174), workspace (134+42), `node:fs` (58).

### 1.2 Density by area [M]

Test files importing an area directly, per 1,000 source lines (crude; transitive testing not counted), and CI unit coverage of that area:

| Area | src lines | test files importing | files/kloc | stmt % | branch % |
|---|---|---|---|---|---|
| agent (core) | 35,182 | 227 | 6.5 | 94.2 | 91.2 |
| agent/subsessions | 9,834 | 59 | 6.0 | 94.2 | 91.0 |
| web (server) | 9,866 | 201 | 20.4 | 91.5 | 86.6 |
| channels | 9,772 | 142 | 14.5 | 92.4 | 87.0 |
| cli | 9,097 | 59 | 6.5 | **72.7** | 70.8 |
| cli/config | 1,704 | 15 | 8.8 | **63.4** | 60.4 |
| sessions | 7,226 | 83 | 11.5 | 94.6 | 89.9 |
| mcp | 6,781 | 87 | 12.8 | 90.5 | 84.8 |
| runtime/opencode | 5,595 | 28 | 5.0 | 94.2 | 89.4 |
| memory | 5,194 | 25 | 4.8 | 95.0 | 89.8 |
| lcm | 4,404 | 40 | 9.1 | 95.8 | 91.9 |
| home | 3,888 | 20 | 5.1 | 96.8 | 91.9 |
| permissions | 2,791 | 34 | 12.2 | 96.5 | 91.9 |
| agent/managed | 2,039 | 5 | 2.5 | 83.8 | 77.8 |
| agent/acp | 1,857 | 6 | 3.2 | 86.7 | 81.2 |
| web/api | 1,498 | 5 | 3.3 | 83.7 | 80.4 |
| browser-takeover | 1,076 | 9 | 8.4 | **35.3** | 35.5 |
| i18n | 1,843 | 16 | 8.7 | 74.1 | 64.4 |
| watch | 1,659 | 85 | 51.2 | 78.7 | 75.9 |
| web/link-preview | 743 | 3 | 4.0 | 80.2 | 72.1 |

Lowest-covered shipped files (>=40 statements) [M]: `src/cli/config/cron.ts` 0%, `src/browser-takeover/bridge.ts` 0.8% (369 stmts), `src/cli/config/owner.ts` 1.0%, `src/cli/init.ts` 8.1% (onboarding), `src/cli/sessions.ts` 14.8%, `src/agent/managed/wiring.ts` 18.2%, `src/cli/daemon.ts` 29.5%, `src/web/api/takeover.ts` 30.4%, `src/cli/lcm.ts` 35.6%. In `web/src` (unit coverage only; e2e is not measured) `composer.tsx` 5.3% of 509, `use-attachments.ts` 0.6%, `chat-glide.ts` 17%, `spaces.tsx` 10%.

22 `src` files (1,806 non-blank lines) are loaded by no test at all; most are type-only, but they include `src/web/child.ts` (143, the web process entry, run as a child by tests so not instrumented), `src/watch/client.ts` (91), `src/cli/runtime.ts` (82), `src/cli/uninstall.ts` (74), `src/cli-main.ts` (69), `src/cli/web.ts` (60), `src/watch/snapshot.ts` (53). Full list: a scratch copy.

### 1.3 Runtime [M]

- CI `test (24)` with coverage: `npm run test:coverage` 482 s; `test (26)` 392 s; sum of per-file durations 704 s. Slowest files: `opencode-gate-corpus` 70 s, `private-memory-gate-adversarial` 46 s, `transcript-rewrite-force` 19 s, `launchd-setup-exit` 19 s, `web-supervisor` 16 s, `agent-push` 16 s, `cli-turn-tracker-model` 15 s.
- CI static job: lint 86 s, typecheck:tests 57 s, deps:check 3 s, knip 4 s.
- e2e: 8 shards, 111 to 387 s each; OpenCode contract 112 s.
- Local [M]: `tsc --noEmit -p tsconfig.json` 4.5 s; one small test file 0.5 s; `turn-dispatch-model.test.ts` 1.8 s. Full suite locally: not measured (instructed not to).

---

## 2. CI gates

### 2.1 Workflows [M] (`.github/workflows/`)

| Workflow / job | Runner | Trigger | Runs |
|---|---|---|---|
| `ci.yml` `static` | ubuntu | every PR + push to main | `npm ci`, `lint`, `deps:check`, `deadcode` (knip), `typecheck:tests` |
| `ci.yml` `test` | ubuntu, Node 24 and 26 | same | `build`, then `test:coverage` (24) / `test` (26) |
| `ci.yml` `opencode-contract` | ubuntu | same | 7 contract files with `TOMO_OPENCODE_CONTRACT=required` after `npm ci` in `contrib/opencode-runtime` |
| `ci.yml` `e2e` x8 | ubuntu, Chromium | same | `build`, `test:e2e:ci` sharded (chat-1, chat-2, home, other-1..5) |
| `opencode-macos.yml` (`kernel sandbox`, `opencode contract (macos)`) | macos-latest | path-filtered PR/push (~40 paths), nightly 09:17 UTC, manual | `vitest run $(grep -l sandboxRunsHere tests/*.test.ts)` (12 files) with `TOMO_SANDBOX_TESTS=required`; the 7 OpenCode contract files |
| `codeql.yml` | ubuntu | | CodeQL |
| `publish.yml` | ubuntu | release published | calls `ci.yml`, checks tag == `package.json` version, `npm ci --ignore-scripts`, `build`, `npm publish` |

### 2.2 What is required to merge [M]

- `gh api repos/shuaiyuan17/tomo/branches/main` -> `protected: true`, `required_status_checks: {enforcement_level: everyone, contexts: [], checks: []}`. **No check is required.** Full protection settings are not readable with this token (404 on `/protection`); no rulesets (`[]`). No CODEOWNERS file. No required reviews observable (120/120 merged PRs have empty `reviewDecision`).
- Merges are done by the agent account (118/120), which also authored 107/120. Merging waits for green checks by convention: of 60 sampled PRs, 55 merged with every check green; 1 (#1248) merged while two e2e shards were still running; 4 (#1214, #1218, #1236, #1237) merged with macOS jobs not green (cancelled).
- No "branch must be up to date" / merge queue [I, from evidence]: PR #1201 had every check green, and its merge commit `7d2a9325` failed `deps:check` on main (`lower-layers-do-not-reach-up: src/todos/ask.ts -> src/channels/text-utils.ts`), a semantic conflict with a concurrent merge.

### 2.3 Coverage floor [M]

`vitest.config.ts`: `coverage: { thresholds: { statements: 86, branches: 81, functions: 85, lines: 89 } }`. Global, no per-file or per-directory thresholds, no `coverage.include`/`exclude`. With Vitest 5 and no `include`, **only files some test loads are in the denominator** (vitest's own d.ts: "By default only files covered by tests are included"), so an untested new module does not lower the figure. The report also counts `tests/helpers/*` (e.g. `/home/runner/.../tests/helpers/scripted-model-server.ts` at 9%) and `web/src` unit coverage. e2e coverage is not collected. Slack to the floor: 1.5 / 2.0 / 1.2 / 1.6 points. History: introduced 2026-12-19 at 87/81/85/90 (`b53af1c6`), lowered the same day to 86/81/85/89 (`3a1fe988`, "slack on the coverage floor"). No ratchet script.

### 2.4 Static gates [M]

- ESLint (`eslint.config.js`): typed rules on shipped code only (`no-floating-promises`, `no-misused-promises`, `switch-exhaustiveness-check`, `complexity` 25, `max-lines` 800, `max-lines-per-function` 150), `no-unsafe-*` outside `src/agent/**` (heap limit), import seams (Claude SDK allowlist, OpenCode door, `node:sqlite` only via `src/db/sqlite.ts`), build-order rule in `agent-parts.ts`, i18n literal-string rule in `web/src`. **Tests are not type-linted**, `no-explicit-any` off in tests, no `vitest/no-focused-tests`/`no-disabled-tests`/`expect-expect` rules.
- Suppression baseline `eslint-suppressions.json`: 80 entries in 50 files (63 complexity, 10 max-lines-per-function, 7 max-lines). ESLint fails when a suppressed file improves until pruned, but nothing compares the file with the base branch. History of the total [M]: 54 -> 47 -> 51 -> 49 -> 48 -> 52 -> 51 -> 49 -> 41 -> 36 -> 31 -> 52 -> 29 -> 21 -> **201** (`ea041e16`, a new rule baselined) -> 158 -> 139 -> 114 -> 81 -> 80. It has grown in at least 5 commits.
- dependency-cruiser (`.dependency-cruiser.mjs`): no runtime cycles, lower layers do not reach up, stores do not load edges, only the CLI loads the CLI, shared modules stand alone.
- knip (`knip.jsonc`): unused files/exports/deps.
- `typecheck:tests` (`scripts/typecheck-tests.mjs`): 752 backend + 126 browser test files checked; "mixed" files (import both web/src and server i18n) are not checked.

### 2.5 Skipped and env-gated suites [M]

Zero unconditional `.skip`/`.todo`/`.only`. 145 conditional `skipIf`/`runIf` lines; 57 of them are `getuid() === 0` (run in CI, which is non-root). In CI `test (26)`: 330 skipped tests.

| Suite / gate | Skipped where | Does ANY CI job run it? |
|---|---|---|
| Kernel-sandbox cases, gated on `sandboxRunsHere` (12 files: `group-sandbox` 37 skipped, `group-sandbox-other-groups` 64, `group-policies-sandbox` 21, `bash-sandbox` 12, `group-memory-view-sandbox` 12, `group-temp` 11, `group-sandbox-symlinks` 11, `group-workspace-loads` 7, `permission-request` 2, `tool-gate` 1, `todo-store-guard` 1, ...) | Ubuntu | **Only** `opencode-macos.yml`: path-filtered, nightly, manual. Of the last 22 runs of that workflow, many jobs were `cancelled` (runner not assigned); 3 of 4 nightly runs and 11 of 18 push runs ended `failure`, all inspected ones by a cancelled job, not a failed test |
| `session-hook-args-pin` 2 cases (`existsSync("/usr/bin/sandbox-exec")`, not `sandboxRunsHere`) | Ubuntu | **No** (not picked up by the macOS job's grep). This is the file whose macOS-only failure was fixed in #1273 |
| `data-volume-alias` (20 skipped), `permissions` case-permuted read, `inbound-storage` APFS clone, `web-tool-images` (`sips`), `machine-monitor` darwin branch, `cli-config-write-guard` darwin case, `sdk-project-dir-agreement` darwin case | Ubuntu | **No** |
| `e2e/group-temp.e2e.ts` 4 cases (`runIf(mac)`) | Ubuntu (e2e runs only there) | **No** |
| OpenCode contract files (`skipIf(!installed)`) | `test` job | Yes: `opencode-contract` job every PR; group sandbox cases (E5, E11) only in macOS job |
| `opencode-login-contract` network case (`TOMO_OPENCODE_LOGIN_NETWORK=1`) | everywhere | **No** |
| `opencode-tool-call` "patchPaths against OpenCode's Patch.parse" (`OPENCODE_PATCH_PARSER`) | everywhere | **No** |
| `web-cost` perf (`TOMO_PERF`) | everywhere | **No** |
| `subsessions-model` `FC_OPS` replay, `private-memory-gate-adversarial` `UPDATE_GOLDEN` recording | everywhere | No (tools, not checks) |
| `group-sandbox` "https under mach deny" (`online`), `bash-sandbox` python3 case, `group-temp` clang/python cases, `archive-image-strip` lsof, `backup-dir` /dev mount | conditional | Only where the tool exists |
| `e2e/message-menu` real-touch case (`skipIf(safari)`) | webkit runs | Chromium only in CI; webkit never |
| Deeper enumerations: `INGRESS_CRASH_DEPTH=2`, `TURN_LIMIT=8000` (default 240 of 8,000 schedules), `FC_RUNS` above 100/150/400, `TRACKER_MODEL_STOPS=3`, `TOMO_STORE_HARNESS_BASE` | n/a | **No** (no workflow sets any of them) |
| `tests/perf/*`, `tests/gallery/*` | n/a | No |

---

## 3. User-facing behaviour map

No feature inventory or list of critical user journeys exists [M]: `docs/` has `commands.md`, `configuration.md`, `channels.md`, `web-ui.md`, `permissions-and-privacy.md` and five `*-invariants.md` files (subsystem state invariants, not journeys); test files are named by feature or invariant id, not journey. The table below is built by the auditor from `docs/commands.md`, README and the test tree.

Levels: **R** real external system; **H** real Agent wiring + fake SDK + fake channel; **B** real browser + real Agent + real web process + mock SDK; **C** real Claude CLI with a fake Messages API; **U** unit (component with fakes around it); **-** none.

| Journey | Highest level reached | Tests (examples) |
|---|---|---|
| Owner DM turn over Telegram | U (channel alone with fake Bot API) + H (Agent with `MockChannel`) | `telegram.test.ts`, `telegram-start.test.ts` (only 2 files use `fake-telegram.ts`), `agent-*` (133 files on `agent-harness`). No test wires the real `TelegramChannel` into a real `Agent`; `web-startup` mocks `TelegramChannel` away |
| Owner DM turn over iMessage | U (fake `imsg rpc` child, hand-written subset `chat.db` tables) + H | `imsg-*` (15 files), `fake-imsg.ts` (13 users). No test wires `ImsgChannel` into `Agent`; real `imsg`/chat.db never |
| Owner DM turn over web | **B** | `e2e/chat*.e2e.ts` (real `WebChannel` + supervised web process + Chromium, SDK = `agent-mocks`), `web-*` units |
| Group turn | H + C (real CLI for tools/MCP/temp dirs) | `group-*` (21), `ingress-ir6-audience`, `group-strict-delivery`, `e2e/group-mcp`, `e2e/group-temp` |
| Summon / dismiss | H + store harness | `summon-*` (4), `summoned-group-lines`, `store-keyed-files` (K1d) |
| Pause / resume | store unit + harness | `pause-store`, `store-keyed-files` (K1p, P1) |
| Steering mid-turn | H (scripted SDK) + C (CLI echo rules) | `turn-dispatch-steer`, `turn-dispatch-interleavings`, `claude-cli-echo-contract` |
| Stop | H | `stop-command`, `turn-dispatch-cancel` (285 expects) |
| `/new`, `/rewind` | H | `turn-dispatch-steer`, `rewind-command`, `per-block-delivery` |
| Restart / crash recovery | H with exhaustive kill/fault enumeration | `ingress-*` (25 files on the ingress harness), `restart-*` (4) |
| Cron job fires and reports | H + store harness | `agent-cron`, `cron-*` (10), `store-cron-crash`, `store-cron-interleave`; `e2e/study-cron` (web editing) |
| Sub-session / task | U (service over fakes) + fast-check model + B (panel) | `subsessions-*` (32), `subsessions-model`, `subsessions-via-main-agent`, `e2e/subsessions-panel`, `e2e/tasks-panel` |
| Web Tasks rail / spaces / shelf / home / usage | B | `e2e/tasks-panel`, `e2e/spaces`, `e2e/shelf*` (4), `e2e/home`, `e2e/home-real`, `e2e/sidebar-usage`, `e2e/study-*` |
| Memory tools | U + B (view) | `memory-*` (31), `e2e/study-memory` |
| Compaction / prune | Rewrite harness + real SDK loader | `transcript-rewrite-*`, `lcm-chain-contract`, `force-compact`, `compact-*`, `prune-tools` |
| Permissions request | U (+ real sandbox-exec on macOS job only) | `permission-request`, `permissions` |
| Credentials broker | U + C | `credential-broker`, `e2e/credential-hooks` |
| MCP sign-in | U | `mcp-oauth`, `agent-mcp-oauth-*`, `agent-mcp-web-login` |
| Notifications (`sendNotification`, push) | H/U | `agent-send-message`, `agent-doorbell`, `push-*` |
| i18n | static/meta | `i18n-catalogs`, `i18n-typecheck`, ESLint i18n rule |
| Browser takeover | U + B | `browser-takeover-*` (5), `e2e/takeover`; `bridge.ts` 0.8% unit coverage |
| `tomo` CLI commands | U; a few spawn the real CLI on a temp HOME | `cli-*` (11), `cli-read-commands`, `cli-config-write-guard`, `todo-cli`, `cron-cli`, `db-cli`; `cli/init.ts` 8%, `cli/daemon.ts` 30% |
| Daemon start (`tomo start`) | U with collaborators mocked | `web-startup` (mocks Agent and channels), `launchd-setup-exit`, `process-handlers`, `pidfile` |
| npm install / upgrade path | **-** | No pack/install smoke test; `prepublishOnly` = build only |
| DB migration / repair | U | `db.test.ts`, `db-migrations-frozen` (digest of each shipped step), `db-cli`; synthetic old DBs only, no fixture of a real older `~/.tomo` |
| Owner upgrade from single identity | golden | `owner-migration-golden` |

**Journeys verified only with fakes at every boundary**: Telegram and iMessage turns (channel code and agent code are each tested, never together and never against the real service), daemon start, MCP sign-in, permissions on Linux, npm install/upgrade (none).

**Fidelity of fakes**:
- `scripted-sdk.ts` documents behaviour "observed" on the real CLI (e.g. which frames carry uuids, `command_lifecycle` order) and `docs/turn-dispatch-invariants.md` records observations of the real CLI ("Observed for F15 and F16") and one finding closed as "a test fake's artefact". **No automated test compares `FakeQuery`'s frames with the real CLI's**; `claude-cli-echo-contract` pins the real CLI's echo order separately. The second fake (`agent-mocks`) is checked against nothing. On SDK bumps (`8824aa83` 0.3.358, `444a75e2` 0.3.357) only `package.json`/lockfile changed; neither fake was touched.
- Telegram: real grammY handlers, hand-written update objects; nothing checks them against Bot API shapes.
- iMessage: fake JSON-RPC child and hand-built partial `chat.db` tables (`CREATE TABLE message (ROWID ..., guid, destination_caller_id)` in `imsg-self-echo.test.ts:88`); nothing checks them against the real schema or `imsg`.
- OpenCode: real package in CI every PR (strongest contract in the repo).

---

## 4. Real integration contracts [M]

| Real thing | Where | When |
|---|---|---|
| Claude Agent SDK `query()` and loaders | ~11 unit files listed in 1.1 | every PR (`npm test`) |
| Real Claude CLI binary (from the pinned SDK), fake Messages API | `claude-cli-echo-contract`, 4 e2e files | every PR |
| Real Anthropic API / a real model | none | never |
| OpenCode `@opencode/sdk` 2.5.1 | 7 contract files | every PR (ubuntu); group-sandbox cases macOS only (path-filtered/nightly) |
| SQLite (`node:sqlite`), filesystem, child processes, cross-process locks | widely (`db`, `db-lock`, `store-cross-process-lock`, pidfile, write races via `tests/fixtures/*-race.ts`) | every PR |
| macOS `sandbox-exec` | 12 files | macOS workflow only |
| Chromium | 46 e2e files | every PR |
| WebKit | `MESSAGE_MENU_BROWSER=webkit` option | never in CI |
| Telegram Bot API | none | never |
| `imsg` / `chat.db` | none | never |
| npm registry install | none | never |

SDK pinned exactly since `6bb91480` (2026-12-23, "Pin the Agent SDK to an exact version again"). Bump verification is the normal suite, including the real-CLI contract files; `claude-cli-echo-contract.test.ts` says "On an SDK bump, alone: npx vitest run tests/claude-cli-echo-contract.test.ts". `session-options-pin` and `internal-tools-pin` pin what Tomo sends, not what the SDK returns. Dependabot: weekly npm and actions, SDK not ignored.

---

## 5. Property / model / fault tests [M]

- **fast-check** (dev dep `^5.0.1`) in 4 files: `turn-dispatch-model` (seed 20261223, 150 runs), `subsessions-model` (seed 20261127, 100 runs, `REGRESSIONS` replayed first, `FC_TIME_LIMIT_MS` 20 s soft cap that skips remaining runs without failing), `force-compact-stretch-model` (400 runs), `subsession-wakes`.
- **Exhaustive enumeration** (hand-rolled, `tests/helpers/ingress-runner.ts`, `interleavings.ts`, `store-harness.ts`, `rewrite-harness.ts`): every recorded durable point is killed or faulted, none sampled. Ingress: kill/fault at every inbox write, transcript append, note write, ack, delivery, CLI prompt; checker with ~20 stable violation codes. Store: registry, pause/summon files, cron (crash, fault, interleave). Transcript rewrites: crash, interleave, depth-2 kills (`transcript-rewrite-depth2` runs in CI). Turn dispatch: 240 of 8,000 schedules, fixed seed.
- All seeds fixed and deterministic; the same cases run on every CI run. **No workflow runs deeper settings** (`INGRESS_CRASH_DEPTH=2`, `TURN_LIMIT=8000`, larger `FC_RUNS`, other `TOMO_STORE_HARNESS_BASE` hours, `TRACKER_MODEL_STOPS=3`).
- Corpora: `private-memory-corpus.ts` (755 lines) judged against an 813 KB golden, the same corpus as OpenCode tool calls (`opencode-gate-corpus`), `opencode-patch-corpus.ts`; `group-policy-pin` enumerates policy combinations.
- Harness limitations stated in the docs themselves: power loss not modelled (`fsync` is a no-op point), two processes inside one critical section not modelled, scripted channels deliver backlog synchronously with settle 0 (production imsg 1,500 ms), module state survives between "worlds" in one process.
- **Stateful subsystems with no harness/model/property test** [M by absence + docs' own gap lists]: sub-session **store** (store-invariants gap #2), memory store, credentials broker, permissions store, web server / auth / SSE / request journal, the channels' own state (imsg cursor/GUID store, grammY offset; ingress doc: "models their custody, not their implementation"), cron scheduler beyond the store, spaces, push, usage ledger, i18n, CLI, the real `PendingNotesQueue` under the sub-session model (subsessions doc: "Worth adding"), web channel journal, `task:`/`space:` keys and `/summon` in the ingress harness.

---

## 6. Differential testing [M]

Present:
- Pins over full output: `session-options-pin` (whole options object over a matrix of session kinds), `session-env-pin`, `internal-tools-pin` (every tool's name, description, JSON schema per caller kind), `reply-block-pin`, `session-hook-args-pin`. Updated with `vitest -u` (`toMatchFileSnapshot`).
- Recorded-before-change goldens: `tool-gate-hooks-parity` (`RECORDED` from the commit before the tool-gate refactor), `provider-model-sites` (fixture recorded before `runtimes.opencode` existed), `owner-migration-golden`, `private-memory-gate-adversarial` (golden, plus "(c) non-Claude tool calls get the same answer").
- Agreement tests: `web-sdk-transcript-agreement` (Tomo's bounded transcript reader vs the SDK's readers on the same files), `sdk-project-dir-agreement`.
- Claude vs OpenCode: same gate corpus through both adapters; `runtime-neutral-session`; no end-to-end turn parity test across runtimes.
- One-off, not in repo: `.claude/wave-notes/check2.mjs` (gitignored) compares comment-stripped ASTs between two refs for comment-only refactors.

Absent: recorded real-CLI stream replays, golden transcripts of whole conversations, old-vs-new behaviour runs for refactors of the agent core.

---

## 7. Mutation testing and assertion quality

- No mutation tool configured (no Stryker or similar in `package.json`/`node_modules`) [M].
- Hand-run mutation checks are recorded as tables in `docs/store-invariants.md` (42 mutants: several survive both new and existing tests, e.g. M13, M40) and `docs/transcript-rewrite-invariants.md` (48 mutants, "new tests kill 36 of 48; existing ones kill 36") and a mention in `ingress-recovery-invariants.md`. **The mutants are not in the repo as scripts**; not reproducible by command [M by search: no `mutant` scripts under `scripts/`, `tests/`].

**Sampling method**: `random.seed(20261226); random.sample(sorted(tests/*.test.ts[x]), 30)`. Per-file regex counts (script output in a scratch copy).

Sample (30 files, 494 tests, 2,136 `expect`): strong matchers (`toEqual/toBe/toMatchObject/toContain/toMatch/toHaveLength/toThrow/...`) 1,874 (88%); "weak" (`toBeDefined/Truthy/Falsy/Undefined`, `not.toThrow()`, `not.toBeNull()`) 128 (6%, many legitimately `toBeUndefined`); call-only (`toHaveBeenCalled()`/`Times`) 29; `toHaveBeenCalledWith` 2; snapshot 1. 0 files with zero `expect`. Whole suite: 40,048 expects, 35,452 strong, 1,798 weak-form, 779 call-only, 193 called-with, 85 snapshot.

AST scan of all 11,847 `it`/`test` bodies (`scripts/noexpect.mjs`): **152 (1.3%) have no direct `expect`/assert**; almost all delegate to harness checkers (`transcript-rewrite-crash` 29, `turn-dispatch-interleavings` 23, `store-registry-crash` 15). 12 files have >40% weak/call-only assertions (`detached-run`, `mcp-sender-agent`, `pending-notes-notice`, `pet-scheduler`, `profile-bindings`, `said-blocks`, `sdk-informational`, `subsessions-pull-request-watch`, `timezone`, `typing-loop`, `web-perf-hygiene`, `web-subsession-work-reopen`).

Concrete examples:
- Strong: `tests/claude-cli-echo-contract.test.ts:197` asserts the real CLI's exact event sequence with `toEqual([...8 events])`.
- Strong: `tests/turn-dispatch-cancel.test.ts` (285 expects over 47 tests) plus trace checkers `expectNoneLost`, `expectDeliveredAtMostOnce`, `expectSerialisedPerKey`, `expectNoTimersLeft`.
- Strong: `tests/store-checker.test.ts:80` tests the checker on a bad case ("a missing or extra active one does not").
- Strong: `tests/db-migrations-frozen.test.ts:11-23` digests the calls of each shipped migration step.
- Weak: `tests/task-tracker.test.ts:126` `expect(t.apply({...})).toBeDefined()` (any return passes).
- Weak/internals: `tests/mcp-sender-agent.test.ts:240-251` replaces `manager.mcp.pushMcpServers` on the live manager reached through `agentInternals(agent)` and asserts `closed` `toBeDefined()` + `toHaveBeenCalled()`. 58 files use `agentInternals`; 211 files use `as unknown as` (621 uses).
- Weak-form: `tests/cron-store.test.ts:89` `expect(job.id).toBeTruthy()`, `:162` `expect(updated.lastRunAt).toBeTruthy()`.
- Interaction-only but meaningful: `tests/typing-loop.test.ts:27-120` counts timer ticks (`toHaveBeenCalledTimes`), the unit's outcome.

---

## 8. Protection against weakened or removed tests [M]

| Vector | Protection |
|---|---|
| `.only` | Vitest `allowOnly` defaults to `!process.env.CI`: a `.only` fails CI. No lint rule locally |
| `.skip` / `skipIf(true)` / deleting a test file / deleting `it` blocks | **None** (no lint rule, no test-count gate, no comparison with base) |
| Loosening an assertion | None besides review; no mutation testing |
| Lowering the coverage floor | Only the AGENTS.md rule; the floor was lowered once (`3a1fe988`) |
| Coverage of new untested files | Not counted (no `coverage.include`) |
| Adding an ESLint suppression | AGENTS.md rule only; baseline grew in >=5 commits |
| Editing a pin/fixture to match new output | `-u` / `UPDATE_GOLDEN=1` / `WRITE_MODEL_SITES_FIXTURE=1` regenerate; 29 of the last 150 commits touched `tests/fixtures/` or snapshots; no owner/CODEOWNERS |
| Raising a timeout | None; 393 explicit timeouts in tests |
| Required review / CODEOWNERS | None (0 human reviews in 120 PRs) |
| "Bug fix needs a test that fails before the fix" (CONTRIBUTING.md:47) | Not checked |

Last 150 commits (`origin/main~150..origin/main`, 2026-12-19..26): 5 test files deleted (`web-compact-button.test.tsx` in #1240, `web-activity-card-markup.test.ts` + snapshot in #1232, `web-subsession-progress-fold.test.tsx` in #1170, `claude-md.test.ts` in #1102). Net `expect(` delta over the window +7,521; 7 commits net negative. Largest:
1. `fc5aa4ad` (#1232) -56 (+104/-160): `web-activity-card.test.tsx` -356 lines, `web-activity-card-markup.test.ts` deleted (-137). Message describes the UI behaviour change; does not mention removing tests.
2. `a5c2ac41` (#1158) -12: removed filter patterns; message explains the behaviour removal ("drop the broader meta-talk patterns and the language check"), so removal is justified by the change.
3. `443850b3` (#1174) -7: shelf batching removed; message explains.
4. `40f47674` -2: retention setting moved into config; tests moved to `config.test.ts`.
5. `e54c5b0d`, `99cb7dfe`, `5b8abb50` -1 each: export removals.

---

## 9. Verification loops for coding agents [M]

- What an agent gets: `AGENTS.md` (root, 9.9 KB, capped by test) + 9 area `AGENTS.md` files (87.6 KB total) with a "Read before you change" table pointing to the invariant docs; PR template checklist (`lint && build && test`). **No** repo-level `.claude/` (it is gitignored; locally only `settings.local.json` with permissions), no hooks (project or user), no git hooks (`.git/hooks` samples only, no `core.hooksPath`, no husky), no project skills or slash commands, no single `verify` script, no changed-file test selection script (`vitest --changed`/`related` not wired).
- Inner loop: `tsc --noEmit` 4.5 s locally; single test file 0.5-2 s; harness files 5-70 s; full suite ~6.5-8 min on a 4-core CI runner; lint 86 s and typecheck:tests 57 s in CI.
- Flakiness (CI on main, last 200 runs, 2026-12-17..26): 11 failures. e2e 7: `small-transitions` "icon swap cross-fades" x3 (same assertion), `chat-media` PDF timeout x2, `selection-glide` x1, `home` `http://127.0.0.1:null` x1, `subsessions-panel` x1. Unit 3: `pidfile` x2 and `recall-scope-all-turns` x1, all machine-dependent, fixed in `68acc1e0` (#1050, "four that depended on the machine": a fake pid that was sometimes real, a real 300 ms search limit, 430 fsynced records over 5 s, a delete race). Static 1: `deps:check` semantic merge conflict. Every failure was followed by a green run on the next commit. Later machine-dependence fix: `64e08f94` (#1250, budget test on a slow machine).
- Real-time dependence: 165 real sleeps (`setTimeout(r, N)`/`sleep(N)`) in 80 unit files; 141 files use fake timers; 166 `waitForTimeout` in e2e.
- macOS vs Linux: no main CI job runs on macOS. Tests whose result can differ by OS and that never run in CI on macOS: `session-hook-args-pin` (sandbox cases), `data-volume-alias`, `permissions` (case-permuted read), `inbound-storage` (APFS clone), `web-tool-images` (`sips`), `machine-monitor`, `cli-config-write-guard` and `sdk-project-dir-agreement` darwin cases, `e2e/group-temp` mac cases. The owner runs on macOS daily.

---

## 10. Release path [M]

`publish.yml`: on release, runs `ci.yml` on the tagged commit, checks the tag equals `package.json` version, `npm ci --ignore-scripts`, `npm run build`, `npm publish` (trusted publishing). `prepublishOnly: npm run build`. **Nothing packs the tarball and installs it** (`npm pack` appears only in a sandbox test that packs a dummy package), nothing checks the `files` list (`dist`, `defaults`, `contrib`, `native`, ...) yields a runnable `tomo`, nothing starts the installed binary, nothing upgrades from the previous published version with an existing `~/.tomo` (DB at schema N-1, old config, old transcripts). DB migrations are tested on synthetic databases (`db.test.ts`), shipped steps are frozen by digest (`db-migrations-frozen`), and one identity migration has a golden (`owner-migration-golden`). Releases: v0.17.0 (12-06) .. v0.19.0 (12-21).

---

## Could not determine

- Full branch-protection settings (token lacks admin; only `contexts: []` visible).
- Local full-suite runtime (not run by instruction).
- Whether macOS-job failures hide real test failures (inspected failures were cancelled jobs; not all were inspected).
- e2e coverage of `web/src` (not instrumented).
- Exact number of "mixed" test files skipped by `typecheck:tests` (CI prints only checked counts: 752 + 126).
