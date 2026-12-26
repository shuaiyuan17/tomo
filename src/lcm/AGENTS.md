# src/lcm

Context management on the SDK's own JSONL session files: range summaries (`compact.ts`), usage breakdown (`stats.ts`), tool-result pruning (`prune-tools.ts`), hierarchical rollups (`blocks.ts` + `runner.ts`: daily → weekly → monthly → yearly), forced compaction. The always-loaded tools `lcm_rollup` and `lcm_prune` (`src/mcp/lcm-tools.ts`) come first in the nudges, the CLI is the fallback, and the model decides.

## Rewriting a JSONL file

- **Any code that rewrites a JSONL file it just read calls `parseJsonl(text, { preserveUnparseable: true })` and writes records back with `serializeJsonlRecord`.** The default drops malformed lines: fine for a reader, permanent data loss for a rewriter. The element type becomes `(T | RawJsonlLine)`, so narrow with `isRawJsonlLine` first. Call `reportRawJsonlLines` after parsing, so kept corruption shows in the logs. Readers keep the default.
- **A rewrite renames only over the file it read**: it reads through an fd held to the rename and passes `refuseIfReplaced(path, fd)` (`src/fs-utils.ts`) as `writeFileAtomicSync`'s `beforeRename`, so a rewrite another process published meanwhile is not undone.
- **A prune archives the records it stubs, as they were, before its rename** (`archiveEvents`, deduped by uuid under the archive lock); an archive it cannot write refuses it. Every caller that rewrites passes the archive path.
- **Every rollup and compact goes through `compactSessionChecked`** (`chain-check.ts`): the staged rewrite is loaded with the SDK's own `getSessionMessages` from a throwaway sibling project dir, and published only if the new block, the older blocks and the fresh tail are all on that chain. Otherwise, or when the loader cannot read it, nothing is written. A kept event whose parent the rewrite removed also refuses it. SDK appends during the check go through the late-arrival splice. `tests/lcm-chain-contract.test.ts` runs this against the installed SDK: an upgrade that changes the loader fails there first.
- **What the check cannot see**: records an open CLI writes AFTER the publish, parented on a removed record. A summary lists the last uuids it replaced (`compactedTail`), and every resume re-links such records first (`relink.ts`).
- **A session whose file was rewritten from elsewhere is reloaded BEFORE its next turn** (`reloadDueBeforeTurn`), not at the end of it.
- **The reload trigger is the only signal across processes.** A rewrite run inside the daemon (`lcm_rollup`, `lcm_prune`) whose trigger append fails reports `triggerMissing`, and the manager reloads the session as if the file were there (`finishCompact`'s `untriggered`). An out-of-process `tomo lcm` killed between its rename and its trigger leaves no signal: the compaction takes effect at the next close or restart.
- What every rewriter (and the transcript rotation) keeps true through a kill, a failed write or another writer, the harness that checks it at every write point, and its open findings are in `docs/transcript-rewrite-invariants.md`.

## Nudges and the spawn gate

Nudges start at `lcm.nudgeAtPct` (default 70): prune → daily rollup → full compact at 80% (`src/agent/context-nudge.ts`). A compact reloads the session, so it is deferred while a background task runs (`compact-reservations.ts`). So that a stream of new subagents cannot defer it forever, at `lcm.blockSpawnAtPct` (default 80) a NEW background Agent/Task launch is refused (`spawn-gate.ts`). The gate reads the nudger's own number on each call (an estimate counts as unknown) and lifts once usage drops. SendMessage, foreground subagents, `task_spawn` and the lcm commands are never gated.

While a group is summoned into the owner's session, its rollups are deferred without arming their cooldown.

With `memory.verify.act` on, the owner DM's daily memory step carries ONE fixed sentence with the number of open findings of the nightly check (`dailyFindingsSentence`) and the weekly one a health line of counts (`src/memory/close.ts`). Never finding text, ids or paths: `processCronMessage` logs every nudge verbatim. The findings themselves come only from `memory_check_list` (`src/mcp/memory-check-tools.ts`), and it, not the nudge, counts a showing (`times_listed`, once a day; parked after three days). With it off every nudge is stage 2's byte for byte (`tests/memory-close-shadow.test.ts`).

## Forced compaction

`src/agent/force-compactor.ts` (daemon half; its header has the steps) and `force-compact.ts` (disk half). A turn that ends at or over `lcm.forceCompactAtPct` (default 95; 0 or 100 is off), or on "Prompt is too long" (the CLI's local refusal included), makes the harness compact the session itself.

- The key is held synchronously at the end of that turn, with the session's ONE rewrite slot: never shared with `tomo lcm` or `lcm_rollup`. No turn runs until it is done. A running turn may end first (bounded, then interrupted).
- Background work does not defer it. It is recorded as interrupted on disk BEFORE the close that stops it; a failed write aborts.
- Everything on disk works on one coordinate system, the active chain (`activeChain`: `parentUuid` walked back from the newest conversation record, cut at the last SDK compact boundary). Ranges go by uuid. Abandoned branches take no part, but records of theirs inside the range are archived with it.
- Prune first, stop if that gets under 70%. The estimate is calibrated only by a reading from a turn that reached the API. Then the oldest stretch (one local day, or a prefix of about `FORCE_COMPACT_MAX_INPUT_TOKENS`, 150K estimated tokens; a soft limit) is summarized by a separate SDK call with no tools, MCP, settings or plugins, not persisted. A cut is never made before a tool result. A failed summary leaves a `[force-archived …]` placeholder; a refused rewrite stops.
- **Stale usage is capped, not zeroed** (`stale-usage.ts`): the CLI's window check anchors on the newest real assistant `usage` on the chain and skips zeros, so an old high reading keeps refusing the compacted session without calling the API.
- The session's notes are queued inside the hold, the owner's DM also getting an owner-only `memory-pass` note (those days do not come due for the rollup that carries the memory pass). The owner gets one notice; for a group, its title only. At most 3 runs per key per hour.
