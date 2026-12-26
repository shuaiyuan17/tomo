# Escaped bugs in Tomo: why the tests did not catch them

Read-only analysis of `origin/main`, PRs #797 to #1273 (merged 2026-12-07 to 2026-12-26). Author: claude-opus-5-5. Nothing in the repo was changed; two old commits were checked out in throwaway worktrees (removed) to run one test file each.

## 1. Population and method

- **Window.** The last 420 merged PRs (`gh pr list --state merged --limit 420`), about 20 days, about 21 PRs a day. No revert commit exists on `main` in the window (`git log --first-parent | grep -i revert`: none).
- **Candidates.** A keyword pass over titles and bodies (fix, regression, no longer, again, lost, twice, wrong, stuck, stall, never, once, flaky, bug, "since #", ...) gave 116; a manual read of all 420 titles added more, for 196 candidates. I read the title and body opening of all 196. About 125 PRs fix at least one defect in shipped behaviour, about 18 fix only tests or CI, and the rest are features, refactors, UI polish, docs and dependency bumps.
- **Classified.** 65 product defects (a row may hold two PRs about the same defect; multi-bug audit PRs are represented by one or two of their items) and 7 test-infrastructure rows. 24 rows (22 product, 2 CI) were analysed in depth: the fix diff, its tests, and the introducing change via `git blame` at the fix's parent or `git log -S/-G`. Two were reproduced by running a single test file at the old commit.
- **Attribution.** "C" = confirmed from the exact lines or by running the test; "P" = probable, from the PR body, the issue or a nearby commit.

**What dominates the window, and why it matters for the numbers.** The window is unusually heavy with agents looking for defects on purpose: nine maintainability waves (#1115 to #1128) with security and reliability audits; "final whole-repository review" PRs (#1183, #1184); four crash, fault and interleaving harnesses (#1220 turn, #1256 ingress, #1258 transcript rewrites, #1266 stores), and their fix PRs (#1227, #1236, #1237, #1239, #1245, #1255, #1257, #1260, #1261). Most of the bugs fixed are therefore **latent defects found by agents reading or stress-testing code**, not regressions someone fell over. The table counts one row per PR, so it undercounts the harness work: those nine fix PRs closed about 25 individual findings (F1 to F15 turn, 9 ingress, 7 transcript).

Taxonomy used (one primary cause per bug): (a) no test at that level; (b) fake did not model the real dependency, or the dependency changed under it; (c) only the happy path: fault, crash, restart or interleaving never exercised; (d) cross-component seam; (e) weak assertion or boundary value; (f) a test pinned the wrong behaviour; (g) platform, time or environment; (h) spec gap, the behaviour was never decided; (i) an audience or privacy rule with no enumerated check across all paths; (j) real-browser behaviour; (m) packaging or release path; (n) **added**: a fix scoped to one call site, leaving a sibling path broken. (k) and (l) are in the brief's list but no bug in this sample has them as primary cause.

Kinds: **REG** = behaviour that worked was broken by a later Tomo PR; **REG-DEP** = broken by a dependency change (Claude CLI / Agent SDK / Node); **INC** = an earlier fix was incomplete; **LAT-NEW** = defect in code under two weeks old; **LAT** = defect present since the feature was written.

How found: O = the owner or people in their groups in real use; H = an agent-built harness; R = review, audit or code reading (mostly agents, mostly after merge); C = CI on a later PR or `main`; L = a local test run in an unusual environment; P = a probe of the real CLI during other work; X = a compiler flag; U = unknown.

"Exists now": does the **class-level** check exist on `main` today (Y), only for this instance or partly (P), not at all (N)? "-" means no class check is named.

## 2. Classified product defects

| # | PR | Area | Defect | Regression or latent | Lived | How found | Cause | Check that would have caught it | Exists now | Attribution | Deep |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | #1252 | web history / transcripts | A send_message whose text opened with MEDIA: was recorded as `[proactive] MEDIA:…`; history no longer saw a tag and showed the path as text | REG (#1145) | 4 d | U | d | Writer/reader round-trip contract: every transcript writer's output fed through every history reader, with marker prefixes as a generated input | P | C | Y |
| 2 | #1121(a) | channels: iMessage | A 'not found' chat.db service answer was cached; once admission depended on it (wave 4) a replayed owner row could never be admitted | REG (#1118, 4e9dd781) | ~10 h | R (3 fresh post-merge reviewers) | d | When a best-effort helper becomes a gate, test its negative and transient answers (row not yet visible) as gate inputs | P | C | Y |
| 3 | #1042 | web UI | Safari's rubber-band bounce gone at the chat's end (every scroll write ended it) | REG (#518, per PR body) | weeks | O | j | A WebKit browser lane for scroll/motion behaviour (CI runs Chromium only) | P | P | N |
| 4 | #902 | channels: iMessage + CLI | /login waited 10 min on the CLI's new shortened sign-in URL; command handler held the iMessage FIFO, inbound silently stalled | REG-DEP (CLI in SDK 0.3.337, bumped #763) | ~5 d to surface | O | b | Real-CLI contract on each SDK bump for every CLI output Tomo parses (login URL, error lines); bounded command hand-off | P | P | Y |
| 5 | #1267 | turn errors / owner notices | 'You've hit your 5-hour limit' told to the owner as a generic error | REG-DEP (CLI wording; regex from #420) | unknown | O | b | Classify on typed SDK fields (apiError.kind) before text; a corpus of real CLI error lines | Y | C | Y |
| 6 | #1177 | group sandbox (macOS) | Every rm in a group's shell failed: the CLI now puts an rm stand-in first on PATH that the sandbox cannot read | REG-DEP (CLI 2.1.354; SDK bump #1162 probable) | ~1 d | L (suite run inside a Tomo session) | b | macOS real-CLI group-shell smoke (write, rm, mktemp) on every SDK bump; CI sandbox lane runs sandbox-exec without the CLI | P | P | Y |
| 7 | #1210 | packaging / release | SDK exact pin silently became ^0.3.357 one day after #1183 declared it pinned | REG (#1199) | ~7 h | U (agent noticed) | m | Meta test: listed deps exact in package.json; .npmrc save-exact | N | C | Y |
| 8 | #1086 | privacy (SDK default) | Claude Code cross-session messaging (ListAgents/SendMessage/inbox socket) was on in every permission-bypassing Tomo session | LAT (dependency default; version not established) | unknown | P | b | SDK-bump checklist that diffs the CLI's new tools/settings defaults; allowlist assertion on session tools/settings | P | P | N |
| 9 | #1171 | web UI (Shelf) | Opening a PDF from the Shelf list on a narrow window still opened a blank tab | INC (#1161 fixed one caller, kept the broken blob fallback) | same day | O (probable) | n | Remove the broken path (PDF opener requires the route) and e2e each opener entry point | P | C | Y |
| 10 | #1161 | web UI (Shelf) | Shelf PDF 'open in new tab' blank: a blob: tab inherits object-src 'none' | LAT (since PDF new-tab opener) | days | O (probable) | j | Real-browser assertion that the opened tab renders | Y | P | Y |
| 11 | #1188 | sessions | Workspace via symlink or NFD path still mapped to the wrong SDK project folder | INC (#1175) | ~1 d | R (code reading, #1178) | b | Same SDK-agreement contract, with symlink and NFD inputs | Y | C | N |
| 12 | #1153 | sub-sessions | Task resume read the SDK's recorded system prompt with a stale nonce; genuine mid-turn input looked forged | INC-class (SDK prompt snapshot found in #819, fixed there for one variant) | 13 d after #819 | U | b | Fake SDK models the prompt snapshot for every session kind (the #1153 test does it for tasks only) | P | C | Y |
| 13 | #819/#818 | sessions / system prompt | Prompt variant switch and memory-change restart had no effect: SDK resends the recorded prompt on resume | LAT | unknown | P (request bodies probed) | b | Real-SDK contract on what a resume sends | P | P | N |
| 14 | #1201 | group privacy | A group could write CLAUDE.md/AGENTS.md in a subfolder; the CLI loads it into the owner's session | INC (#1039 closed the root only; its test asserted `sub/CLAUDE.md` is a group's to write) | 6 d | R (audit) | f | Real-CLI probe of what the CLI auto-loads at every depth, as a contract test | Y | C | Y |
| 15 | #1089 | delivery | A bare NO_REPLY reached the owner via the turn record (web/app) and send_message direct | LAT (record pinned by tests/web-routing since #380, 09-16; direct path never filtered) | ~3 mo | O | f | One property over every outlet: no sink ever emits a bare sentinel | P | C | Y |
| 16 | #1071 | web composer | After #1068 a stream-confirmed send still left tray and reply strip | INC (#1068, post-merge review) | <1 d | R | n | Composer e2e covering each acceptance route (added) | Y | C | N |
| 17 | #1229 | web history / transcripts | The CLI's '[Request interrupted by user]' record counted as a new turn, regrouping rows | LAT-NEW (#1225) | 1 d | R (follow-up) | b | Recorded real SDK transcript corpus run through every transcript reader | P | C | Y |
| 18 | #1211 | push / delivery | send_message in a turn from the iOS app went to the last chat, no push | LAT-NEW (#1200) | 1 d | O (probable) | h | Routing matrix test: turn source x proactiveDelivery mode x phone present | P | P | N |
| 19 | #1262 | push | With several phones, one success counted as delivered; failed phones got no retry or fallback | LAT-NEW (#1200) | 3 d | U | c | Per-device fault injection | P | P | N |
| 20 | #1131 | ingress / inbox | A message queued across three clean restarts was given up with a false crash notice | LAT-NEW (durable inbox, wave 4) | ~3 d | U | c | Multi-restart sequences in the ingress harness (exists since #1256) | Y | C | Y |
| 21 | #1000 | OpenCode, voice, memory check | Seven review bugs in 2-day-old code (e.g. OpenCode group sessions had no group context block) | LAT-NEW | 1-3 d | R | d | - | - | P | N |
| 22 | #999 | group permissions | request_permission answered already_allowed for another group's folder the gates refused | LAT-NEW (#992) | <1 d | R | i | Audience matrix shared by request_permission and the gates | P | P | N |
| 23 | #937 | delivery | Cut-off reply joined to an error could ship a MEDIA: path named in an API error | LAT-NEW (#936, 'Codex review clean after 5 rounds') | <1 d | R (post-merge) | i | Attachment parser applied to every text that reaches a sink | P | P | N |
| 24 | #1054 | cron | A one-shot missed by more than its window still fired (a day late); tool descriptions said it was skipped | LAT (#450, 11-07, explicit `isSingleFire` exclusion) | 40 d | R (probable) | h | Assert the claims tool descriptions make | P | C | Y |
| 25 | #1183(a) | channels: Telegram | dispatch() returned void, so grammY could confirm an update before the inbox had it; a crash lost the message | LAT (04-26) | 8 mo (mattered from 12-19) | R (final review) | c | Adapter-level crash test (fake Bot API acks); the ingress harness fakes channels, and void hid the promise from no-floating-promises | P | C | Y |
| 26 | #1175 | sessions / LCM | SDK project folder wrong when the workspace path had _ space or non-ASCII; compaction, rewind, web transcripts found nothing | LAT (06-23, hand copy of the SDK's private rule) | 6 mo | L (58 tests failed on a Mac whose TMPDIR has _) | b | Contract test pinning the copy to the SDK's reader (added) | Y | C | Y |
| 27 | #1140 | web / attachments | Owner's own Shelf files refused by the web mirror: the store judged every session with the group policy | LAT (#511 store + #886 Shelf deny) | 11 d | U | d | Per-session audience matrix over every attachment sink | P | C | Y |
| 28 | #1055 | web server | Five write routes missed the owner check | LAT | weeks | R | i | Table test: every write route x every gate (added) | Y | C | Y |
| 29 | #1184/#1185 | group privacy | A group's turn could react/edit/unsend/rename in other chats, incl. the owner's DM; reply_to likewise | LAT | unknown | R (final review) | i | Chat-action x audience matrix | P | P | N |
| 30 | #1038/#1039 | group privacy | The CLI auto-loaded workspace CLAUDE.md (and @imports) into group sessions; groups could write files loaded into the owner's | LAT | unknown | R/P | b | Enumerated contract of what the CLI loads by itself | P | P | N |
| 31 | #1263 | group privacy | A configured plugin's hooks or mods could undo group limits | LAT | unknown | R | b | - | - | P | N |
| 32 | #981/#983 | group privacy | Group shell could read other groups' memory; symlink race past file-tool gates | LAT | unknown | R | i | Deny matrix under the real sandbox | Y | P | N |
| 33 | #1034 | group privacy (macOS) | /System/Volumes/Data alias of a path escaped allow/deny comparison | LAT | unknown | R | g | macOS path-alias corpus | P | P | N |
| 34 | #967/#968 | group privacy | ~ not expanded / relative path judged against the workspace but opened against the cwd | LAT | unknown | R | d | Property: the path judged is the path opened | P | P | N |
| 35 | #1044 | group privacy | A background subagent started on a summoned group's turn was later judged as the owner's | LAT | unknown | R | i | - | - | P | N |
| 36 | #1008 | group privacy | Permission request posted in the group with its path, args and brief | LAT | unknown | O (group member, #1003) | i | Audience matrix for permission prompts | P | C | N |
| 37 | #1009 | MCP sign-in | Provider's raw OAuth error text logged and sent to the owner's chat | LAT (since MCP OAuth) | ~4 mo | R (#898, code reading) | i | Redaction property over every output | P | P | N |
| 38 | #1264 | MCP sign-in | Issuer and PKCE checks the MCP auth spec requires were missing | LAT | unknown | R | h | Spec conformance checklist | P | P | N |
| 39 | #1239 | turn dispatch | A background report's text was joined onto the reply of the message waiting behind it (F9) | LAT (class first fixed in #502, 11-14) | unknown | H (turn harness) | c | Turn harness interleavings | Y | P | Y |
| 40 | #1227 | turn dispatch | Shutdown refused nothing a CLI never took; Stop landed on the wrong turn (F1,F3,F5) | LAT | unknown | H | c | Turn harness | Y | P | N |
| 41 | #1236 | turn dispatch | Signal-killed CLI not retried; folded messages answered twice; Stop did not drop a queued message (F2,F6,F8) | LAT | unknown | H | c | Turn harness | Y | P | N |
| 42 | #1237 | sub-sessions | A cancelled task's turn was run again (F10,F11) | LAT | unknown | H | c | Turn harness | Y | P | N |
| 43 | #1245 | turn dispatch | Stop, then the CLI dies: the message re-ran unstopped | LAT | unknown | R (#1238, found reading #1236) | c | Model test with death-under-Stop (added) | Y | C | Y |
| 44 | #1255 | turn dispatch | Stop as a reply finished reported the wrong outcome; the test fake ended a turn twice | LAT | unknown | H | b | Fake-vs-real CLI conformance for the scripted SDK | P | P | N |
| 45 | #1257 | ingress / privacy | Recovery note quoting owner DMs readable by a summoned group's turn; a turn could start during stop; replay wrote its entry twice | LAT | unknown | H (ingress harness) | i | Ingress harness | Y | P | N |
| 46 | #1260 | ingress | After a restart the message Tomo was cut short on was never answered | LAT (never decided) | unknown | H | h | Restart-mid-turn journey | Y | P | N |
| 47 | #1261 | transcripts | Repair could throw or lose a concurrent write; failure after rename misreported | LAT | unknown | H (rewrite harness) | c | Rewrite harness | Y | P | N |
| 48 | #1209 | LCM | lcm_rollup/prune refused up to 10 min after a background task was stopped or its report folded | LAT | unknown | O (#1202, 'five refusals in eight minutes') | b | Recorded real-CLI event traces as fixtures (24 runs recorded in the fix) | P | C | Y |
| 49 | #820 | LCM | Compact from another session: next turn ran on old context, records orphaned, summaries dropped | LAT | ~2 wk after issue | O (#665) | c | Real SDK loader contract (added) | Y | C | N |
| 50 | #1012 | sub-sessions | task_message sent during task_compact silently lost | LAT | unknown | O (group member, #1011, logged) | c | Interleaving test compaction x message | P | P | N |
| 51 | #1271 | groups / usage limits | Group messages during a usage limit failed instantly and were read 12 h later (no heartbeat) | LAT (never decided) | unknown | O ('the night this happened') | h | Journey per session kind: limit hit, limit resets | P | C | Y |
| 52 | #1004 | sub-sessions | A finished task stayed under Needs you after the owner replied | LAT (never decided) | unknown | O (probable) | h | - | - | P | N |
| 53 | #1007 | groups | Group got an English 'Busy right now' when the owner's session was busy | LAT (design) | unknown | O (group member, #1005) | h | - | - | C | N |
| 54 | #1118(b) | channels / admission | Telegram unreachable at boot stopped the daemon; SMS spoofing the owner admitted as owner | LAT | unknown | R (audit) | c | Startup fault injection; admission by transport | P | P | N |
| 55 | #1119 | LCM / config | lcm.dailyFreshTail: 0 compacted none of today's events (index one past the end) | LAT | unknown | X (noUncheckedIndexedAccess) | e | Boundary values for numeric config | Y | C | N |
| 56 | #826 | CLI | --min-size 2k read as 2 (nearly all tool results pruned); read commands deleted sessions | LAT | unknown | R (audit) | a | CLI argument tests | P | P | N |
| 57 | #851 | CLI | Startup failure before the log opened left the daemon running | LAT | unknown | O (onboarding run) | c | - | - | P | N |
| 58 | #857 | CLI / launchd | KeepAlive relaunched a setup failure every 30 s forever | LAT | unknown | O (onboarding run) | m | - | - | P | N |
| 59 | #1150 | turns / logging | Every restart logged a background turn as failed and could notify the owner | LAT | unknown | O (25 lines in the log) | c | - | - | C | N |
| 60 | #1216 | web composer | An interrupted message from days ago shown as the latest | LAT | unknown | O (probable) | h | - | - | P | N |
| 61 | #1068 | web composer | Sent text stayed in the composer (IME, lost POST answer) | LAT | unknown | O (#1066) | j | Playwright composer e2e (added) | Y | C | N |
| 62 | #1032/#1033 | web server / UI | Bundle chunks counted against an 8-request limit (429), overlays stuck invisible; lazy chunks failed forever after upgrade | LAT | unknown | C (flaky motion e2e) / O | j | Stale-chunk e2e (added) | Y | P | N |
| 63 | #1247 | channels / web | iMessage U+FFFC placeholder drew an empty bubble | LAT | unknown | O (probable) | b | Recorded chat.db row corpus | P | P | N |
| 64 | #1013/#1015 | channels | Telegram videos dropped without a word; files over 32 MB dropped; downloading iMessage video reported missing | LAT | unknown | O (probable) | b | - | - | P | N |
| 65 | #1121(b) | turn dispatch | A hard Stop closed the session without the manager knowing; next turn resumed beside an exiting CLI | LAT-NEW (wave 4) | ~1 d | R | c | - | - | P | N |


## 3. Test and CI infrastructure escapes

These are bugs in the tests, not the product, but they decide how much a green run can be trusted.

| PR | Area | Defect | Kind | Lived | Found | Cause | Check | Exists | Attribution | Deep |
|---|---|---|---|---|---|---|---|---|---|---|
| #1259 (fix of #1256) | test harness | Simulated kill called vi.clearAllTimers(), which reset the faked clock to the real install time; with RUN_EPOCH fixed at 07:00Z, every ingress crash test failed from 13:00Z | REG (#1256) | ~2 h 20 m | C (PR #1258's run) | g | Fixed epochs far from the wall clock; a CI leg with a shifted clock | N | C (ran: 3 fail at 212e214d, pass at 2c5ed626) | Y |
| #1273 (after #1263) | privacy tests | Test still expected the old refusal; passed on Linux (shell always withheld), failed on macOS | REG (#1263) | ~2 h | L (macOS run) | g | Full suite on macOS nightly; the macOS lane selects files by grep for sandboxRunsHere and never ran this file | P | C (ran: fails at c74f2c55 on macOS) | Y |
| #1041 (after #1035) | browser tests | Main red ~4 h: motion test read before animationstart fired | REG (#1035) | ~4 h | C | g | - | n/a | P | N |
| #1029 | unit tests | Node 26.15 changed realpath; a test asserted Node's behaviour, red on every PR | REG-DEP | - | C | g | - | n/a | P | N |
| #880, #1166 | unit / browser tests | Cron words failed after 10 PM; Shelf e2e failed in the first 50 min after midnight UTC | LAT | - | C | g | Shifted-clock and TZ legs | P | P | N |
| #1212, #1195, #1177(tests) | test env | Tests failed with TMPDIR unset, inside an agent's shell (inherited env), or under the Tomo home | LAT | - | L | g | Run the suite under a sanitized env | P | P | N |
| #1250, #1050, #806, #994, #1251 | test timing | Budgets and waits that assumed a fast machine | LAT | - | C | g | - | n/a | P | N |

Two of these were reproduced:
- **#1256 -> #1259.** At `212e214d` (#1256), `tests/ingress-ir4-row-states.test.ts` run at 21:00Z gives 3 failed / 5 passed ("received at the crash: replayed whole, told as late"); at `2c5ed626` (#1259) it passes 10/10. `RUN_EPOCH` is `2026-12-25T23:00:00-08:00`. It passed when written because the wall clock was near the epoch; it went red exactly when the replay window (6 h) ran out. `main` CI never ran in the failing window (no push between 13:00 and 13:26Z); PR #1258's CI hit it at 13:10.
- **#1263 -> #1273.** At `c74f2c55` (#1263), on this Mac, `tests/session-hook-args-pin.test.ts` fails: `expected 'rewritten' to be 'deny'`. On Linux a group's shell is always withheld, so the stale expectation held for the wrong reason. The macOS workflow did run on #1263 (its paths match `src/agent/sdk-options.ts`) and passed, because its sandbox job runs only `$(grep -l sandboxRunsHere tests/*.test.ts)`, and this file has no such marker.

Also seen: the macOS workflow ended `failure` on 5 of about 12 `main` runs on 12-24/25. All five were a job hanging and being cancelled after 15 minutes, not test failures, so a red macOS badge had stopped meaning anything. Two PR bodies record known-red local tests treated as background: #1267 ("`tests/group-temp.test.ts` ... fails on this machine without the change") and #1177 ("Full suite inside a tomo session: 9 failures").

## 4. Counts (65 product defects)

| Kind | n |
|---|---|
| Latent since written (LAT) | 45 |
| Latent in new code, found < 2 weeks (LAT-NEW) | 8 |
| Incomplete earlier fix (INC) | 5 |
| Regression by a later Tomo PR (REG) | 4 |
| Regression via dependency drift (REG-DEP) | 3 |

| How found | n |
|---|---|
| Review / audit / code reading (R) | 24 |
| Owner or group members in real use (O) | 21 |
| Agent-built harness (H) | 8 PRs (about 25 findings) |
| Unknown (U) | 6 |
| Local run in an unusual environment (L) | 2 |
| Probe of the real CLI (P) | 2 |
| Compiler flag (X) | 1 |
| CI (C) | 1 |

| Primary cause | n | of which owner-found |
|---|---|---|
| (b) fake did not model the real dependency / dependency drift | 15 | 5 |
| (c) happy path only: fault, crash, restart, interleaving | 15 | 4 |
| (i) audience/privacy rule not enumerated across paths | 9 | 1 |
| (h) spec gap: never decided | 8 | 5 |
| (d) cross-component seam | 5 | 0 |
| (j) real-browser behaviour | 4 | 3 |
| (f) test pinned the wrong behaviour | 2 | 1 |
| (n) fix scoped to one call site | 2 | 1 |
| (m) packaging / release path | 2 | 1 |
| (a), (e), (g) | 1 each | 0 |

| Area | n | owner-found |
|---|---|---|
| permissions / privacy / sandbox | 12 | 1 |
| web server and browser UI | 9 | 5 |
| turn dispatch | 8 | 2 |
| transcripts / LCM | 7 | 2 |
| channels (Telegram, iMessage) | 6 | 3 |
| sub-sessions | 4 | 2 |
| push / delivery | 4 | 2 |
| groups (usage limits, busy) | 3 | 2 |
| CLI / launchd | 3 | 2 |
| sessions / registry | 2 | 0 |
| ingress / inbox | 2 | 0 |
| credentials / MCP sign-in | 2 | 0 |
| cron, packaging, other | 1 each | 0 |

Class-level check exists now: Yes 21, Partial 32, No 1, none named 11.

### What the numbers say

- **True regressions of working behaviour are rare: 7 of 65 (11%).** Three of the seven came through the Claude CLI / Agent SDK changing underneath Tomo (#902 login URL, #1267 limit wording, #1177 `rm` stand-in on PATH), not through a Tomo diff. Of the four caused by Tomo PRs, one is a release property (#1210 pin), one is old (#1042, from #518), and two are recent and instructive (#1145 -> #1252, #1118 -> #1121(a)). Add the five incomplete fixes (#1171, #1188, #1153, #1201, #1071), where a bug thought fixed was still there at a sibling path.
- **What the owner fears most (an agent's large change breaking something that worked) is the least common pattern in this record.** The common pattern is a defect that was always there, in a path nobody exercised: crash or restart timing, a non-owner audience, a CLI behaviour the fakes do not model, a decision nobody made.
- **CI caught almost nothing pre-merge, by construction:** each row escaped CI. Only one product defect was first surfaced by CI at all (#1032, through a flaky motion test). None of the seven regressions was caught on the PR that introduced it.
- **Owner-found bugs cluster differently from agent-found ones.** Owner-found: dependency behaviour (5), spec gaps (5), happy-path-only (4), real browser (3). Agent-found: privacy enumeration and crash interleavings. Web UI and channels give the owner most of their bugs (8 of 21) and have the least harness.
- **Areas that still produce escapes with no harness at their boundary:** channel adapters (real Telegram and iMessage payloads, ack timing; the ingress harness fakes the channels), every outlet that renders model text (no single property over all sinks), the browser on WebKit (CI runs Chromium only), the Claude CLI's own behaviour on a bump (contract tests cover echoes, internals and the project folder, not login output, error lines, auto-loaded files, PATH, defaults), push / iOS, and CLI and launchd paths.


## 5. The most instructive cases

1. **#1145 -> #1252, writer/reader seam (REG, 4 days, C).** #1145 made one parser require that a `MEDIA:` tag open its line, and updated every reader and 20+ test inputs to match. One writer, `send_message` direct mode, records `[proactive] <text>`, so a send that opened with a file put the tag mid-line, and web history showed the path as words. `git blame` at the fix's parent: the `findAttachmentTags(content, ...)` line is from `12974be0` (#1145). No test fed what a writer records into the history reader. The cheapest check is a round-trip contract: every transcript writer's output, through every reader. No review is recorded on #1145.
2. **#1118 (wave 4) -> #1121(a), a best-effort helper promoted to a gate (REG, ~10 h, C).** `ChatDbServiceLookup` had cached "not found" since July (`34726a2b`), which was harmless. Wave 4 (`4e9dd781`) made admission depend on it, so a replayed owner row whose service was not yet visible was skipped for good. Three fresh reviewers caught it after merge. Any change that turns a helper's answer into a security input should test that helper's negative and transient answers.
3. **#1199 -> #1210, a rule stated and not enforced (REG, ~7 h, C).** #1183 announced "The Agent SDK is pinned exactly". The next day `npm install` in #1199 wrote `^0.3.357`. Only a comment in `tests/agent-sdk-internals-contract.test.ts` says the SDK is pinned. Still true today: no `.npmrc` `save-exact`, no test. A reviewer reading the two-line `package.json` diff would have caught it.
4. **#1263 -> #1273, green on Linux for the wrong reason (C, reproduced).** See section 3. The class is "a platform-dependent assertion whose two platforms disagree for different reasons", and the macOS lane runs a grep-selected subset.
5. **#1256 -> #1259, an epoch near "now" hides a clock leak (C, reproduced).** If `RUN_EPOCH` had been years away from the real clock, the leak would have failed at authoring time. Related: #880 and #1166 (failures by time of day), #1250 and #1050 (machine speed).
6. **#1039 -> #1201, a test pinned the wrong security behaviour (INC, 6 days, C).** #1039 measured what the CLI loads at the workspace root and wrote a test asserting `sub/CLAUDE.md` "is" a group's to write (`it("... the same name in a folder is", ...)`). The CLI loads nested instruction files when the owner's session reads beside them, so a group could plant instructions in the owner's session. An audit found it. The pin encoded an untested belief about the real CLI. #1039's body records "No Codex review (quota)".
7. **#819 -> #1153, a dependency behaviour learned once and fixed for one variant (INC-class, 13 days).** #819 found that the SDK resends a conversation's recorded system prompt on resume, and fixed the shared-prompt variant only. Task sessions kept the default; their nonce changes per build, so after a resume genuine mid-turn input looked forged. The fake SDK did not model the snapshot until #1153, and then for tasks only.
8. **#1161 -> #1171, a fix that kept the broken path (INC, same day, C).** #1161 fixed the pane's new-tab button by framing the PDF route, but left `useFileOpener`'s blob-tab fallback, which it had just proven blank under `object-src 'none'`. The Shelf list card did not pass the route, so it fell back. Removing the broken path, or making the route required, prevents the whole class.
9. **#902, #1267, #1177: parsing the CLI's prose and environment (REG-DEP).** The login URL regex, the usage-limit regex (from #420, which knew "limit" and "session limit"), and a sandboxed PATH all depended on unversioned CLI output. They surfaced 1 to 5 days after SDK bumps (#763 to 0.3.337; #1162 to 0.3.354, probable). #902 was the worst felt: the owner's iMessages were silently not answered, because the hung `/login` held the inbound FIFO. #1267's fix (classify on `apiError.kind` first) is the right class-level fix; the other two are instance fixes. The real-CLI group-shell test (`tests/e2e/group-temp.e2e.ts`) is `runIf(mac)`, and CI's e2e runs on Linux, so it runs only by hand.
10. **#1089, a sentinel rule enforced path by path (LAT, ~3 months, C).** A bare `NO_REPLY` reached the owner through the turn record (web, app) and `send_message` direct. `tests/web-routing.test.ts` had pinned the record `"Visible block\nNO_REPLY"` since #380 (09-16). Earlier NO_REPLY fixes covered other outlets one at a time. The class needs one property over every sink.
11. **#1183(a), the harness fakes the boundary where the bug lives (LAT, 8 months, C).** Telegram's `dispatch()` returned `void` and did not await the handler, so grammY could confirm an update before the inbox had it. `void` also hid the promise from `no-floating-promises`. The ingress harness fakes channels, so it could not see this. A final whole-repo review found it.

## 6. Ranked systematic causes, and the check for each

1. **The real Claude CLI / SDK behaves differently from the fakes, or changes (b): 15 defects plus 3 of the 7 regressions.** Check: an SDK-bump lane that runs a real-CLI probe suite with the scripted model server (no model calls), on Linux and macOS, whenever `package.json`'s SDK version changes. It should cover: the login output, a corpus of real error lines, which files the CLI auto-loads, the shell's PATH and env, a diff of new default tools and settings, transcript record shapes (interruption notes), what a resume sends as the prompt, and task-notification semantics. Plus a rule: classify on typed SDK fields, never on CLI prose. Exists: partial (`claude-cli-echo-contract`, `agent-sdk-internals-contract`, `sdk-project-dir-agreement`, `lcm-chain-contract`, OpenCode contracts).
2. **Fault, crash, restart and interleaving never exercised (c): 15.** The four harnesses now cover turn dispatch, ingress, transcript rewrites and stores, so this class should fall there. The gap is at their edges: channel adapters (Telegram ack, iMessage FIFO and chat.db timing), push delivery, sub-session compaction against messages (#1012). Check: extend the ingress harness down to the adapters, with a fake Bot API and a fake chat.db.
3. **Audience and privacy rules without an enumerated check (i): 9, and 12 of 65 defects were in privacy code.** Check: one table-driven matrix, session kind x audience against every sink, tool, chat action, prompt block and attachment path. Add a meta test that fails when a new route, tool or sink has no row; `web-write-gate.test.ts` (#1055) already does this for routes. Exists: partial (that test, the private-memory golden, `group-workspace-loads`).
4. **Spec gaps (h): 8, of which 5 were owner-found.** Tests cannot catch what was never decided. Check: a short table of journeys (usage limit hit and reset, restart mid-turn, owner session busy, reply to a finished task, a phone missing a push) with one cell per session kind (owner DM, group, summoned group, task, space). Each cell is either decided and tested or listed as open. Reviewers ask "what does this do for the other session kinds?"
5. **Incomplete fixes and classes not swept (n plus INC): 5 incomplete fixes, plus 2 recurrences of an earlier-fixed class (#502 -> #1239; NO_REPLY).** Check: a bug-fix PR lists every sibling call site or outlet, and how each is covered, or removes the broken path. Prefer one enumerated test over one per instance (#1055 is the model).
6. **Seams between components (d): 5.** Check: writer/reader round trips, and "the path judged is the path opened" (#967 and #968).
7. **Real-browser behaviour (j): 4, of which 3 were owner-found.** Check: a small WebKit leg for scroll, motion and composer tests (CI is Chromium only; #1252 already runs two tests in WebKit).
8. **Pins of beliefs (f): 2, plus the stale pin in #1273.** Check: a security pin that says "X is allowed" must cite a real-dependency probe; a behaviour change must grep for tests asserting the old behaviour on every platform.
9. **Packaging (m).** Check: a meta test for exact pins of listed dependencies, or `save-exact`.
10. **Time, platform and environment in tests (g): 7 infrastructure rows, 3 of which turned PRs or `main` red.** Check: fake-timer epochs far from now; a CI leg with a shifted clock and TZ; the full suite (not a grep subset) on macOS nightly; the suite under a sanitized env (`env -i`, no TMPDIR, no agent variables); fix or quarantine the macOS job hang so red means red again.

## 7. Review effectiveness

- **There is no GitHub review trail.** Of 13 introducing PRs sampled (#1035, #1039, #1068, #1086, #1118, #1145, #1161, #1190, #1199, #1200, #1225, #1256, #1263), 12 have 0 reviews and 0 comments (#1200 has one review). Review evidence exists only in PR bodies, and inconsistently: 8 of those 13 bodies mention no review at all, and a ninth (#1256) records only a mutation run. Four bodies say the external Codex review was skipped for quota (#1035, #1039, #1055, #1068).
- **Reviews work, but mostly after merge.** Post-merge or later reviews found: #1121 (three fresh reviewers; the wave-4 admission regression within ~10 h), #1071 (#1068 incomplete), #937 (#936, whose body says "Codex review is clean after 5 rounds"), #1094 (#1086), #1192 (#1190), #1238 (found reading #1236), #1229 (#1225), #1201 (audit of #1039). The cheapest improvement visible in the record is to run the same fresh-reviewer pass before merge on PRs that touch admission, privacy, delivery or the dependency pin, and to record its result in a fixed place.
- **Would a reviewer reading only the introducing diff have caught it?** #1199 (caret): yes, easily. #1118 -> #1121(a): yes, shown by the post-merge reviewers who did. #1161 -> #1171: likely, since the fallback was visible in the diff. #1145 -> #1252: maybe, if asked "who writes text this parser now reads?". #1225 -> #1229: maybe. #1039 -> #1201: unlikely without CLI knowledge, since the test said it was safe. #1263 -> #1273 and #1256 -> #1259: unlikely; the old test passed and the clock leak is subtle. #902, #1267, #1177: no diff to review; only a real-CLI lane catches these.

## 8. Tests weakened to get a change through

Method: for all 420 merges, the first-parent diff, flagging PRs that change `src/` or `web/src/` and also remove more `expect` lines than they add, delete test files, add `skip`/`todo`/`skipIf`, or remove more `it(` than they add. There were 55 hits, all inspected at the stat or diff level:
- The added skips are `it.skipIf(process.getuid?.() === 0)` (unreadable-file tests cannot run as root) and platform `runIf`.
- Deleted tests go with removed features (#830, #837, #839, #957, #1174) or UI rewrites with replacement tests (#1170, #1232, #1240), or are renames (#1102: `claude-md.test.ts` became `agents-md.test.ts`).
- Changed expectations are disclosed and justified in the PR body: #1089 (the NO_REPLY record pin), #1201 (`sub/CLAUDE.md`), #1145 (mid-line tag inputs), #1177 (golden re-recorded; every verdict unchanged), #1273, #1029 (assertions about Node's own behaviour removed), and timing budgets loosened (#1041, #1050, #1250).

**I found no undisclosed weakening.** Two softer risks: re-recording goldens and flipping "PIN (holds on main)" tests is routine, so a wrong flip would look ordinary; and known-red local tests are being waved through (section 3).

## 9. What I could not establish

- How 6 defects were found (U), and whether several marked "O (probable)" were really the owner's own reports.
- The exact CLI versions that brought the `rm` stand-in, the shortened login URL and cross-session messaging on by default (attributed to bumps as probable).
- The individual age of each harness finding (F1 to F15, ingress F1 to F9); the docs do not date them.
- Reviews run locally and not written into the PR body: their absence in the record is not proof they did not happen.
- Anything before #797. Twenty days is a short, unusual window (audit and harness heavy), so the proportions describe this period, not Tomo's long-run escape profile.
- Severity in the field: no evidence that any privacy defect here was ever exploited.
