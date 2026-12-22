# How fast the web UI is

Measurements for a before and an after, not tests: nothing here runs in CI or has a pass mark. Each one starts the real server on made-up data (`sandbox.perf.ts`: 1,200 messages, seven tool calls before each reply, tasks, a full Shelf and Study), drives Chrome, prints its numbers and stops.

```sh
npm run build
node tests/perf/run.mjs first-load             # until the conversation is on screen, cold and warm
node tests/perf/run.mjs first-open             # the first opening of the Shelf, the Study, the Tasks rail and ⌘K
node tests/perf/run.mjs long-day               # memory and cost after 400 more messages in an open page
node tests/perf/run.mjs running                # what a running call and running tasks cost while nobody touches the page (macOS)
node tests/perf/run.mjs first-load --phone     # 390 px, CPU slowed 4x, 60 ms / 20 Mbit/s
node tests/perf/run.mjs first-load --assets /tmp/before   # another build's dist/web-assets, on this checkout's server
```

For a comparison, copy `dist/web-assets` of each version aside and run them in turns (before, after, before, after), at least three times each.

- **Use a quiet machine.** Each sample waits until 60% of the CPU is idle (`CALM=40` for less) and is taken again when that was no longer so at its end. A run that says `noisy` is not a number.
- `running` counts instructions, not CPU time: a busy machine changes the percentage several times over, the instructions hardly.
- In `long-day`, `offEnd` is how many frames found the view away from its end. A few are normal (a frame begins before the new message is placed); hundreds mean it stopped following.
- It needs Google Chrome (`BROWSER_CHANNEL=chromium` uses Playwright's own), and for `running` a C compiler.
