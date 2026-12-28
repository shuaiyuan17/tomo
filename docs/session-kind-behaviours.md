# Session-kind behaviours

What each kind of session does, behaviour by behaviour. Each cell is one of three things:

- the test that pins it;
- `undecided`, with what the code does today;
- `n/a`, with the reason.

The data is in `tests/helpers/audience-session-kinds.ts`. `tests/audience-session-kinds.test.ts` fails when:

- a cell is empty;
- a pinned cell names a test title that is not the title of an `it()`/`test()` call in its file;
- a `SessionKind` has no column;
- an undecided cell has no question below.

For who may *see* what (private memory, outlets, tools per audience), see the [audience matrix](audience-matrix.md).

## The columns

The columns follow `sessionKind` (`src/sessions/keys.ts`). The owner's DM is split in two, because a summoned group's turn runs on it with different rules.

| Column | Kind |
|---|---|
| The owner's own turn on `dm:` | `owner-dm` |
| A summoned group's turn on `dm:` | `owner-dm` |
| A group's own session | `group` |
| A sub-session (`task:`) | `task` |
| A space (`space:`) | `space` |
| A legacy raw DM key | `raw` |

## The table

A cell shows the file of the test that pins it. The data file has the exact test title.

| Behaviour | Owner `dm:` | Summoned | Group | Task | Space | Legacy DM |
|---|---|---|---|---|---|---|
| Private chat provider chosen in `tomo init` | init-opencode | n/a | n/a | n/a | n/a | n/a |
| Reply target | agent-inbound-entry | agent-inbound-entry | agent-inbound-entry | subsessions-agent | web-spaces | agent-inbound-entry |
| Steer | agent-inbound-entry | agent-prompt-variant | group-strict-delivery | subsessions-mid-turn-input | web-spaces | agent-inbound-entry |
| Stop | web-turn-signals | web-stop-agent | web-stop-agent | subsessions-agent | web-spaces | web-turn-signals |
| `/new` | agent-commands | audience-session-kinds | agent-usage-limit-wake | n/a | n/a | agent-commands |
| `/rewind` | rewind-command | rewind-command | rewind-command | n/a | n/a | n/a |
| Commands allowed | agent-commands | agent-commands | agent-commands | n/a | n/a | agent-commands |
| Memory tools | memory-tools-wiring | memory-tools-wiring | memory-tools-wiring | memory-tools-wiring | space-memory | n/a |
| Compaction / prune | sdk-options | lcm-runner | sdk-options | sdk-options | sdk-options | sdk-options |
| Restart recovery and wake | interrupted-wakes | ingress-f3-wake | ingress-f3-wake | subsessions-service-recovery | web-spaces | interrupted-wakes |
| Usage-limit handling | agent-usage-limit-wake | usage-limit-wakes | agent-usage-limit-wake | usage-limit-wakes | usage-limit-wakes | usage-limit-wakes |
| Full context (automated turns held) | agent-context-block | agent-context-block-chatter | agent-context-block-chatter | context-block | context-block | n/a |
| Owner notices | agent-owner-error-notice | agent-owner-error-notice | agent-owner-error-notice | subsessions-notice-via-main | undecided | audience-session-kinds |
| Attachments | agent-inbound-entry | agent-inbound-entry | agent-inbound-entry | subsessions-addressing | web-channel | n/a |
| Permission requests | agent-permissions | agent-permissions | agent-permissions | audience-matrix | audience-matrix | n/a |
| Sub-session start | spawn-on-owners-word | group-subsessions | group-subsessions | audience-matrix | audience-matrix | n/a |
| Cron | agent-cron | cron-mcp-tools | cron-mcp-tools | subsessions-agent | audience-matrix | owner-migration-golden |
| A reply refused twice | reply-undelivered-notice | n/a | reply-undelivered-notice | reply-undelivered-notice | reply-undelivered-notice | reply-undelivered-notice |

The legacy column: a raw DM key is history. The owner's messages run on `dm:`, which `tests/audience-matrix.test.ts` pins. A raw key stays live only while the owner's adoption of it is deferred, and it then behaves as the owner's private chat: the behaviours a turn on it has are pinned on it, and the rest are n/a.

## Questions for the owner

One cell is undecided: a question with a recommendation, and nothing here decides it in code. When it is decided, write its test, put the file and title in the cell, and remove the question.

**`notices × space`: where should a space's held-back failure go?**

- *Today:* to the owner's private chat, labelled as the space's, with no `/rewind` hint (pinned by `tests/audience-session-kinds.test.ts`).
- *Why it is not simply moved:* the space's web feed has no way in for it. The web outlet only answers a request, and a held-back failure answers none, so the feed needs an entry of its own: a new outlet (with its audience-matrix row) and a feed entry the iOS app reads.
- *Recommendation:* show it in the space's own feed, since the space has no chat, as a change of its own that adds that entry. Until then it stays in the private chat.

A choice outside the table: **`lcm_*` on a barred turn.** The rollup nudge is deferred while a group is summoned in (`lcm/runner.ts`, pinned by `lcm-runner.test.ts`), a nudge that carries the memory step is dropped if a summon starts, and the forced compaction's memory-pass note is held from summoned turns (owner-audience). A summoned group's words are recorded as `from:group`. The one path left is the model calling `lcm_rollup` itself on a summoned turn. That summarises DM history already in the session's context, so it is no audience leak. *Optional:* deny `lcm_rollup` and `lcm_prune` on a barred turn, so only the owner's own turns rewrite the owner's history.

## How to add a row or a column

- **A new behaviour:** add a `KindRow` with all six cells.
- **A new session kind:** add it to `KIND_COLUMNS`. The test fails until every row has a cell for it.
