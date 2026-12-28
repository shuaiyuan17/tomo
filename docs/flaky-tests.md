# Flaky tests

A red CI run must mean a real defect. This page has the rules that keep it so, and the flakes
known and still open.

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

- **Act on a page once it is still.** A touch or a click sent as soon as the page connected, while
  the list was still filling and scrolling to its end, lands somewhere else: wait for the last
  message and the list at its end first.
- **No lint rule bounds the step between two frames:** on the held clock that shape is the right
  check, and telling the two apart needs to know where the frames came from. A review does.

To see a test fail the way it does on CI, slow the browser down:
`TOMO_E2E_CPU_SLOWDOWN=20 npx vitest run --config vitest.e2e.config.ts tests/e2e/<file>`
(Chrome's CPU throttling on every page, `tests/setup/e2e-cpu-slowdown.ts`). Run one browser at a time.
To find an assertion that depends on frames on a fast machine, make every frame of the page longer
(a busy loop of about 50 ms in its frame callback): a check that counts frames, needs one partway or
bounds the step between two fails at once.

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
  the next test, on folders `afterEach` deleted. A test that makes something large (a tree of
  50,000 folders) removes it itself, inside its own limit, not the next test's `beforeEach` inside a
  hook's 10 s.
- **Sleeps in test bodies have no lint rule.** Most are fair (a fake clock's flush, a window in which
  nothing may happen, a stand-in's own delay); the ones that synchronise are found by a loaded run,
  not by their shape.

To see a unit test fail the way it does on a loaded machine, run its file 20 to 30 times with two
workers while busy loops hold every core.

## Quarantine

For a flake that could not be fixed yet, and only that: add it to `tests/e2e/quarantine.json` with
the file, the test's exact title, the date (`since`) and how it failed. The blocking `e2e (...)`
jobs then skip it (`TOMO_E2E_QUARANTINE=skip`), and `e2e (quarantine)` runs only the listed tests,
continuing on error. That job must never be a required check.

`tests/e2e-quarantine.test.ts` fails the unit suite when the list holds **more than three** tests,
one **older than 14 days**, or a title that is not in its file. At 14 days: fix it, or delete the
test. Moving the date is not a fix. To fix one, take it off the list in the same change.

## Known, still open

- **`chat-glide`: a message the list moves within the 400 ms entrance hold rises a second time.**
  A product bug, pinned as it is by "pinned bug: a message moved while it rises" in
  `tests/e2e/chat-glide.e2e.ts`: React moves the row's element when the order changes, the moved
  element starts its CSS entrance again from nothing (it blinks out and rises again), and the hold
  ending cuts that short. Fixed, the test's count is 1.
- **Quarantined**: each test in `tests/e2e/quarantine.json`, with how it failed.
- **Seen failing once, not reproduced, not changed**: `chat` › 16,000 three-byte characters (a 30 s
  timeout on a 2 s test); `pidfile` › a CLI in another time zone finds the daemon (a 5 s timeout);
  `recall-scope-all` and `recall-scope-all-turns`; `bash-sandbox` › `..` the way the kernel does
  (Node 26 only).
- **The riskiest synchronisers left** among the bare waits in the suppressions (most of the rest are
  windows of absence that only need their reason written down): `drawn()` in `home.e2e.ts` (1.8 s
  for the room's walks and fades; it needs an idle signal from the room), `chat-order.e2e.ts`, and
  `message-menu.e2e.ts`, whose long-press `hold()` is 520 ms against a 450 ms threshold.
- **Time bounds kept, each two-sided or a budget the lint rule cannot reach**:
  - `continuity-script` › kills the whole process group: a 500 ms script timeout that must come
    after the script has written its child's pid (a spawn measured at 14 ms at worst under load).
  - `web-file-uploads` › slow uploads: 300 ms for eight slow uploads to reach the server before the
    ninth must be refused, inside the 800 ms they last (it needs a count from the server to wait
    on); and a refused upload cut off within 1 s, against the 300 ms limit it is given (`cut.ms`).
  - `web-cost` › the year's cost: 200 ms for the best of five warm requests over 36,000 rows, 2 s for
    the cold one. A performance budget, not a wait.
  - Near the default 5 s, with time that is real waits, which load does not stretch:
    `web-file-uploads` › slow uploads, `browser-takeover-bridge` (a 1.2 s window after a 1 s poll),
    `agent-push` (the relay's retries).
