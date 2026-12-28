# Flaky tests

A red CI run must mean a real defect. This page has the rules that keep it so, and what was
found when they were written.

## The rules for a browser test

- **Wait for the condition, never for a time.** A fixed `waitForTimeout` as a synchroniser passes
  on a laptop and fails on a loaded two-core runner. Wait on what the page shows: a locator
  assertion, `expect.poll`, and the helpers in `tests/helpers/`:
  - `e2e-box.ts`: `settledBox` (a box that has stopped moving), `boxValue`, `settledScroll` (a
    scroll position that has stopped), `animationsDone` (every finite animation on the page has
    ended: the condition a sleep "for the animation" hoped for).
  - `e2e-web.ts`: `webPort`, the web process's port once it is up. `WebSupervisor.start()` also
    resolves when its child missed the startup deadline and another is on its way.
  - `held-clock.ts`: to look at an animation's frames, hold the page's clock (and with
    `css: true` its CSS animations) and move it a frame at a time: `framesUntil` reads every frame
    until the change has settled. The browser's own frames are as many as the runner had time to
    draw, which can be none of a 150 ms fade.
- **An assertion does not depend on which frames were drawn, how many, or how far apart.** A
  loaded runner draws one frame of a 200 ms glide, or none, and two frames far apart in time show a
  steady glide as a jump. So a test never needs some drawn frame to be partway, never counts
  frames, and never bounds the step between two drawn frames. It holds the animation and reads it:
  `holdNext` (`tests/helpers/motion-frames.ts`) catches the first animation an element gets (Web
  Animations, CSS animations and transitions) as it is made, holds it at points of its duration
  and reads the page there, or keeps it held while the page does something else (a second pick
  mid-fade). What Motion plays on the page's own clock (a layout animation) is stepped on the held
  clock, where a bound per frame is a bound per 16 ms of the page's time. Failing both, a rate:
  a distance against `performance.now()` stamped in the same frame callback, said so on its
  line. How many times something started or in what order comes from its events
  (`animationstart`, `animationiteration`) or a `MutationObserver`, not from frames that saw it.
  What every frame must show (one way only, never two at once, never off its row) may still be
  read frame by frame: fewer frames show less of it, never a fault that is not there. A sampling
  window ends on a condition (nothing animates any more, the thing is gone), not after a time.
- **A wait that must be a time says why on its line**: `// wait-ok: <reason>`, on the line or the
  one above. The fair reasons: a window in which something must *not* happen, a sampling window,
  a press held past a threshold the UI defines, a poll's interval. The lint rule
  `e2e-waits/no-bare-wait` (`eslint.config.js`) enforces it in `tests/e2e/` and `tests/helpers/`.
  The waits that predate it are listed in `eslint-suppressions.json`, which only shrinks; fix one
  and `npm run lint:prune`.
- **No retries.** Nothing here retries a failed test, in vitest or in CI. A flake is fixed, or
  quarantined (below), never re-run until green.
- **A timing claim is relative.** A unit test that wants "linear" compares two sizes (see
  `tests/web-highlight.test.ts`); a budget in ms is what a loaded runner overshoots.

To see a test fail the way it does on CI, slow the browser down:
`TOMO_E2E_CPU_SLOWDOWN=20 npx vitest run --config vitest.e2e.config.ts tests/e2e/<file>`
(Chrome's CPU throttling on every page, `tests/setup/e2e-cpu-slowdown.ts`). Run one browser at a time.

## The rules for a unit test

The same, with a lint rule for the budgets in ms only (below):

- **Wait on the condition**, with `vi.waitFor` / `expect.poll`. Their default timeout is 1 s: a wait
  around a spawned process gets a longer one, said why on its line.
- **No budget in ms around a wait.** "Returned before X" is an order, not `Date.now() - started`:
  - a flag X sets, read when the call returns. Timers fire in order however loaded the machine, so
    an answer on a timer longer than the deadline's, set after it, has not come
    (`voice-inbound` › gives up on a message's transcripts);
  - the same call twice at once, with the deadline under test and with twice that, the longer
    started first: the shorter ends first (`web-link-preview-fetch`, `nearAndFar`);
  - a child that would outlast the test: when the call returns, it is gone (killed), or a mark it
    leaves when done is not there yet (given up on without waiting for it);
  - a count of what was done, where the time was a proxy for it: no lock taken, a late file looked
    at once (`store-cross-process-lock`, `imsg-inbound-files`).
- **A wait in the code under test runs on a fake clock.** `vi.useFakeTimers({ toFake: ["setTimeout",
  "clearTimeout"] })`, then `advanceTimersByTimeAsync` to just short of the deadline (not over yet)
  and to it (over). "At once" is over with no time moved at all. Read the flag before awaiting the
  call, so a wait that never ends fails the assertion and not the test's limit.
- **"Linear" compares two sizes**: `growth` (`tests/helpers/growth.ts`) times the work once on an
  input four times the size against four times on the small one, best of fifteen rounds taken in
  turns, and the ratio stays under `LINEAR` (2: linear is about 1, quadratic 4). The two sides of a
  passing ratio take as long as each other: a 5 ms measurement fits in one slice of the scheduler and
  a 60 ms one does not, so one of each read as quadratic under load. It does not hold under memory
  load (busy loops and processes allocating as fast as they can), where the large input falls out of
  cache and the small ones do not: linear work read 2 to 3.
- **Or a budget at a size where linear and quadratic are far apart**, with a reason: load only slows
  a quadratic run, so the bound sits a few times over the slowest linear run seen under memory load
  and under the fastest quadratic one (`redact`, `memory-files-list`, `forged-tomo-event`,
  `recall-score` › up to the cap).
- **A bound that must be a time says why**: `// wait-ok: <reason>`, at the end of its line or alone
  on the line above. The fair reasons here: the bound only tells a finite wait from one that never
  ends, or from one that runs its full length, or linear work from quadratic, many times over the
  work. `unit-clock/no-elapsed-budget` (`eslint.config.js`) flags an elapsed time without one: a
  clock read (`Date.now()`, `performance.now()`, `process.hrtime`) minus anything, or a variable
  holding one, under `toBeLessThan(OrEqual)`, `.not.toBeGreaterThan(OrEqual)` or in
  `expect(elapsed < n)`. A lower bound is left alone: load only lengthens a wait.
- **`fs.watch` is not a test's clock on macOS.** It goes through FSEvents: a new watcher's first
  event took a median 0.25 s on a quiet machine and over 10 s on a loaded one, and `close()` blocks
  the whole thread until FSEvents answers (median 6 ms, but 1.3 s at p90 and 3.9 s at worst on a
  loaded one). inotify on Linux has neither, so CI does not show it. The daemon's own file
  watching polls for this reason (`src/fs-poll.ts`), and its tests drive the poll with fake
  timers (`tests/fs-poll.test.ts`, `tests/continuity-script.test.ts`, `tests/home-store.test.ts`).
  A test of code that does use `fs.watch` hands the event over itself; a test of something else
  stubs the part that watches (`tests/web-startup.test.ts` stubs the home).
- **Stop what the test started.** A daemon part left running keeps its timers and watchers into
  the next test, on folders `afterEach` deleted.

## Quarantine

For a flake that could not be fixed yet, and only that: add it to `tests/e2e/quarantine.json` with
the file, the test's exact title, the date (`since`) and how it failed. The blocking `e2e (...)`
jobs then skip it (`TOMO_E2E_QUARANTINE=skip`), and `e2e (quarantine)` runs only the listed tests,
continuing on error. That job must never be a required check.

`tests/e2e-quarantine.test.ts` fails the unit suite when the list holds **more than three** tests,
one **older than 14 days**, or a title that is not in its file. At 14 days: fix it, or delete the
test. Moving the date is not a fix. To fix one, take it off the list in the same change.

## What was found (2026-12-26)

Every failed CI run on main since 2026-12-08 (of 400), and every attempt of a pull request's run
that was then re-run (since 2026-12-13): 71 failures of browser tests across 25 tests, and 25 of
unit tests across 13. A few on pull requests were the change itself; most were flakes, and most of
those were already fixed by the time this was written. What was left:

| Test | Failures | Cause | Now |
|---|---|---|---|
| `small-transitions`: an icon swap cross-fades | 7 (3 on main) | test: frames counted on the machine's clock; a loaded runner drew one frame of a 150 ms fade | held clock; reproduced at 20x throttle, fixed |
| `small-transitions`: a deleted cron job collapses; the reduced-motion one | 3 | test: the same, and a 1.5 s window the server's answer outlasted | held clock, CSS animations held too; waits for the row count |
| `chat-glide`: every message comes in the same way, once | 1 | **product**: a message the list moves within the 400 ms entrance hold replays its CSS entrance (it blinks out and rises again), and the hold ending cuts it short | pinned by a test that reproduces it on a held clock; the old test waits for the entrance to end first |
| `home`: the room sits on the theme | 1 (main) | test: read the web process's port before it was up (`127.0.0.1:null`) | `webPort`, in all 34 files |
| `chat-media`: a PDF in the chat opens in the page | 2 (main) | unknown: timed out waiting for the Download button's download; not reproduced in 8 runs at 6x throttle | quarantined |
| `chat` › 16,000 three-byte characters | 1 (main) | unknown: a 30 s timeout on a 2 s test; not reproduced | watched |
| `web-highlight` › linear in unclosed openers | 2 (main) | test: a 25 ms budget, overshot at 26 and 28 ms | compares 10k against 40k characters |
| `message-menu` › a real touch | 1 | test: the finger went down as soon as the page connected, while the list was still filling and scrolling to its end | waits for the last message and the list at its end; reproduced at 6x and 12x throttle (3 of 3), fixed (4 of 4) |

Fixed before this page, each after its failures: `motion` (frames on the machine's clock, now a
held clock), `signals` and `home` › trade places (a box measured before it was laid out),
`selection-glide` › the type chip (a label's colour fading ahead of the pill, a product fix),
`chat-history` › jump-to-latest, `chat-glide` › a message just as the conversation opened,
`spaces` (a menu still leaving), `shelf` › PDF full screen (a box mid-glide), `chat-media` › a
bubble's height (sub-pixel), `subsessions-panel` (a reply set after the send), `study-cost`,
`imsg-inbound-attachments` (a budget a slow machine ran out of).

Not reproduced and not touched: `pidfile` › a CLI in another time zone finds the daemon (one 5 s
timeout), `recall-scope-all` and `recall-scope-all-turns` (one each), `bash-sandbox` › `..` the way
the kernel does (Node 26 only, none since 2026-12-16).

The remaining bare waits in the suppressions are mostly windows of absence that only need their
reason written down; the riskiest synchronisers left are `drawn()` in `home.e2e.ts` (1.8 s for the
room's walks and fades; it needs an idle signal from the room), `chat-order.e2e.ts`, and
`message-menu.e2e.ts`, whose long-press `hold()` is 520 ms against a 450 ms threshold.

## What was found (2026-12-27)

Two unit test files that failed on a loaded machine and passed alone. Reproduced by running the
file 20 to 30 times with two workers while busy loops held every core.

Then the rest of the unit tests, from a scan and a timed run of the whole suite: every assertion on
an elapsed time (23 upper bounds, 6 lower), 166 real sleeps in test bodies and 234 `vi.waitFor` /
`expect.poll`, and the 88 tests over 1.5 s. The 136 files with any of them ran three times with two
workers while two busy loops per core held the machine, before the changes and after. Before, one
failure (below); after, none, then the files changed here ran again the same way (and `growth` came
out of those runs as it is, above). Most of the rows below were not seen failing: they depended on
the clock all the same, and hold however slow the machine.

| Test | Before | Cause | Now |
|---|---|---|---|
| `continuity-script` › the manual trigger file | 6 of 25 runs | test: waited 1 s (`vi.waitFor`'s default) for an FSEvents event; with 10 s it still failed when the machine was busy enough | the runner polls for the trigger, and the test moves a fake clock; 0 of 30 |
| `web-startup`, a different test each time | 2 of 17 runs (5 s timeouts, then the next test failing on the one left running) | test: every `tomo start` here ran the real home, whose watchers' `close()` blocked the thread (2 to 3.5 s a test in the CPU profiles; single tests took up to 22 s), from its own stop and from earlier tests' homes polling folders `afterEach` had deleted | the home is a stand-in like the other parts; 0 of 30 |
| `voice-reply` › gives up without waiting out the cap; the Ogg copy in the cap | not seen failing | test: `Date.now() - started` under 650 ms against a 700 ms synthesis, and 400 against 500 | asserts the synthesis or copy had not finished when the call returned |
| `group-workspace-loads` › nor the shell's, after the 50,000 folders | 1 of 3 loaded runs of the 136 files below (`HookTimeoutError`, 10 s) | test: the 50,000-folder test left its tree, and the next test's `beforeEach` removed it inside a hook's 10 s | the test removes its own tree, inside its 120 s |
| `opencode-session` › the timeout, a lost stream or a Stop while a finished turn's context is being read | not seen failing; 3 s of a 5 s limit, all of it a real wait | test: waited out the context read's real 3 s deadline | held clock; 28 ms |
| `web-startup`, every test that starts the web process | not seen failing; up to 1.6 s alone and 3 s loaded, on the default 5 s | test: each start spawns the real web process, which compiles its TypeScript through tsx | a limit for the file that fits the spawn, said why |
| `web-memory-view` › unmatched marks; `recall-score` › bounded time | not seen failing; CPU work took up to 4.8 times as long loaded | test: budgets in ms on CPU work, 1 s | `growth`: once on four times the input in under twice the time of four times on the input (bounded: under half) |
| `redact` › no quadratic backtracking; linear on quoted values; `memory-files-list` › 600 files | `growth` (above) failed 9 of 40 runs of `memory-files-list` under memory load, ratios 2.0 to 2.9 | test: the large input falls out of cache under memory load and the small ones do not | budgets with a reason at 8 and 64 times the sizes: 1 s against 174 ms linear loaded and 4 to 57 s quadratic; 3 s against 1 s and 4 s |
| `recall-score` › up to the cap | the bounded-time test did not reach it: quadratic work inside the cap met only the 5 s limit | test | 100k characters in under 1 s, against 180 ms loaded and 2.5 s for a scan that looks back for each word's start |
| `memory-verify` › stop() waits, bounded; `usage-limits-log` › waits at most the bound; `startup-view` › at once on a fresh failure; `home-tool` › no wait; `managed-backend` › processed_at after the final idle | not seen failing | test: `Date.now() - started` under 1 to 10 s, around a timer in the code | held clock: not over just before the deadline, over at it; "at once" over with no time moved. A wait for the quiet period fails in 30 ms, where it timed the test out |
| `voice-inbound` › the budget is spent | not seen failing | test: 1 s for a 30 ms budget | an answer on a 1 s timer, set after the budget's, has not come |
| `web-link-preview-fetch` › gives up at its deadline (2) | not seen failing | test: 1.5 s for a 300 or 400 ms deadline | the same fetch with twice the deadline, started first, ends second (`nearAndFar`); a deadline floored at 1 s fails it, and passed the budget |
| `subsessions-pull-request-watch` › a child holds the output | not seen failing | test: 3 s for a 200 ms kill | a holder that leaves a mark after 3 s, fifteen times the deadline: the call returned without it. A deadline twenty times as long fails it; the holder is one process, killed by its folder's name whatever it got to |
| `web-screen` › killed when it hangs | not seen failing | test: 3 s for a 200 ms kill | waits for the helper's pid, then the helper is gone when the call returns. A helper left running, which the budget let through, fails it |
| `store-cross-process-lock` › the hot path takes no lock | not seen failing | test: 500 ms a call, standing for "took no lock" | counts the calls that went for a lock: none |
| `imsg-inbound-files` › waits once per message | not seen failing | test: 1.5 s for one 400 ms wait, where two also fit | the second late file is looked at once (with a wait of its own, three times) |
| `tailscale-serve` › gives up on its own clock | not seen failing; 6 s of real wait | test: 9 s for a 6 s deadline | the deadline on a fake clock, the CLI real: over at 6 s with its own error. A 13 s deadline fails it |
| `shelf` › a file's and a folder's time | not seen failing | test: within 2 s of the clock read at the assertion | equal to the file's own mtime |

`home-store`, `home-status`, `home-web` and `home-tool` started a real home each test and closed
its three watchers in `afterEach`: on a loaded machine a test of a few ms took 4 to 5 s, all of it
in the hooks. The daemon did the same at shutdown. The home and the continuity trigger poll
(`src/fs-poll.ts`): their `stop()` clears a timer.

In `continuity-script` the scripts' own timeout is the production 30 s (a short one only where
timing out is the point), and the background-child test checks the child is still running when the
call returns, then kills it, instead of timing it and leaving a `sleep 30` behind.

Not changed:

- `continuity-script` › kills the whole process group: a 500 ms script timeout that must come after
  the script has written its child's pid (a spawn measured at 14 ms at worst under load).
- `web-file-uploads` › slow uploads (line 404): 300 ms for eight slow uploads to reach the server
  before the ninth must be refused, inside the 800 ms they last. Two-sided; needs a count from the
  server to wait on.
- `web-file-uploads` › the same test: a refused upload cut off within 1 s, against the 300 ms limit
  it is given (`cut.ms`, out of the lint rule's reach). Not seen failing loaded (2.4 s for the test,
  alone and loaded).
- `web-cost` › the year's cost: 200 ms for the best of five warm requests over 36,000 rows, 2 s for
  the cold one. A performance budget, not a wait; out of the lint rule's reach.
- With a `wait-ok:` reason, besides the budgets above: `forged-tomo-event` › linear in its length (10 s,
  where quadratic work takes minutes and linear 0.1 s, 0.5 s loaded), `db-lock` › waits for a holder about to finish (9 s for a 400 ms hold,
  against a 10 s wait it must not sleep out), `sleep` › a zero wait (a finite bound tells it from
  "no limit"), `opencode-plugin-contract` › the permission hook (5 s for three answers from a local
  host; the sessions are opened outside the timing) and the pump's stop (2 s, against a stream that
  never ends).
- Tests near the default 5 s whose time is real waits, which load does not stretch: `web-file-uploads`
  › slow uploads (2.4 s), `browser-takeover-bridge` (2.1 to 3.3 s loaded: a 1.2 s window after a 1 s
  poll), `agent-push` (1.7 s: the relay's retries).

`unit-clock/no-elapsed-budget` holds the budgets in ms, with no suppressions: of the 23 sites it
flagged, 15 changed form and 8 kept a budget with a reason. A rule like `no-bare-wait` for the 166 sleeps did not
land: most are fair (a fake clock's flush, a window in which nothing may happen, a stand-in's own
delay), and the ones that synchronise are found by a loaded run, not by their shape.

## What was found (2026-12-28, the nightly deep run)

| Test | Failures | Cause | Now |
|---|---|---|---|
| `chat-glide` › back from another tab, what came meanwhile is simply there | 1 (WebKit, Linux) | **product**: `useAppeared` read `document.hidden` in the render and again in its effect; shown again in between (a slow engine took the test's return there), the effect counted as new a message the render had put on screen without its entrance, and the next render faded it in | the render's reading is the effect's; a test shows the page again between the two, which failed on both engines before |
| `chat-glide` › every message comes in the same way, once | 1 (WebKit, Linux): the live reply's fade in `cut$` | **product**: the entrance hold (400 ms) counted from the commit, the 260 ms fade from the first frame that painted it; a long task between the two ended the hold mid-fade. A recorded reply's wait for its last block's fade counted the same way | both count from that frame; a test with a 300 ms task there failed on both engines before (4 runs in 5: when the browser paints before the effect runs there is nothing to catch), and passes after |
| `home` › the conversation opens beside the room | 1 (Chromium at 4x, Linux): `partway frames in 0,…,0,398.59375,400` | test: "some frame partway" counted the frames drawn; mounting the conversation took most of the 200 ms slide, so the first frame drawn had it 99.6% open (379 of 400 here at 12x) | `slideFrames` also holds the column's first animation as it is made, at half its duration, and `expectSlide` asks that one to be partway, with the gap unchanged; a column with no transition fails it. Also `home` › below 1440px (the rail's swap) and `chat-history` (the rail) |
| `selection-glide` › a pick mid-way turns the highlight from where it is | 1 (Chromium at 4x, Linux): `61 → 91.8 → 121.9` | test: a bound on the step between two drawn frames (30 px); two frames of a steady glide far apart in time are 30 px apart. With every frame of the page made about 50 ms longer (a busy loop in its frame callback), the four glide tests of the file failed on a fast machine | the glides step on the held clock (Motion plays a layout animation on the page's clock): the pick itself moves the highlight nowhere (read just before it and as it leaves it, no time gone by), then under 30 px a frame of 16 ms, heading for Home from its turn. A pick that starts the glide again from the row it was leaving fails it, as does a glide made instant |

Then every assertion of the same kind in the browser tests, found by their samplers (`requestAnimationFrame` loops,
`frames`, `slideFrames`) and changed to the rule above: what needed a frame partway holds the animation
(`chat` › overlays on their first open, `view-fade` › a view, a second switch, a Study page, `study-cost` › Refresh,
`selection-glide` › the theme toggle and the type chip), what counted frames or animations seen on them reads events
or every change instead (`view-fade`'s fade counts, `chat` › the cold start's entrance, `chat-history` › the jump
pill leaving, `selection-glide` › a reload), and what bounded a lag in frames holds the list's glide still at points
of its way (`message-menu` › the menu goes with its message). A sampling window that ended after a time ends on a
condition (`slideFrames`, `selection-glide`). The same busy loop failed three of the old `view-fade` tests, and
showed two assertions that depended on how fast the page loaded, not on frames: the
conversation's own content fade on a slow start counted among the Study's (`view-fade` › content that kept its
skeleton, and › moving around fades nothing), and "came at once" meant within 300 ms of real time (the page's
clock stands still while the Study loads). At 12x, `chat` › the cold start's entrance ran past its 600 ms: it was timed
from the first frame that showed the start to the frame each layer's animation started in, so it counted the page's
first render (200 ms there) and the wait for a frame. It is timed from the page's first render going on, and each
layer from when its element was put on the page or given its class; the start must come before that render. Each changed assertion fails on the break it guards, checked by making
that break in the product.

No lint rule for "a bound on the step between frames": on the held clock the same shape is the right check, and
telling the two apart needs to know where the frames came from.
