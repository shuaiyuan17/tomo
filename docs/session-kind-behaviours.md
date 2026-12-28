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
| Reply target | agent-inbound-entry | agent-inbound-entry | agent-inbound-entry | subsessions-agent | web-spaces | undecided |
| Steer | agent-inbound-entry | agent-prompt-variant | group-strict-delivery | subsessions-mid-turn-input | undecided | undecided |
| Stop | web-turn-signals | undecided | undecided | subsessions-agent | web-spaces | undecided |
| `/new` | undecided | undecided (pinned) | agent-usage-limit-wake | n/a | n/a | agent-commands |
| `/rewind` | rewind-command | undecided | rewind-command | n/a | n/a | n/a |
| Commands allowed | agent-commands | agent-commands | agent-commands | n/a | n/a | undecided |
| Memory tools | memory-tools-wiring | memory-tools-wiring | memory-tools-wiring | memory-tools-wiring | space-memory | n/a |
| Compaction / prune | sdk-options | lcm-runner | sdk-options | sdk-options | undecided | undecided |
| Restart recovery and wake | interrupted-wakes | ingress-f3-wake | ingress-f3-wake | subsessions-service-recovery | web-spaces | undecided |
| Usage-limit handling | agent-usage-limit-wake | usage-limit-wakes | agent-usage-limit-wake | usage-limit-wakes | usage-limit-wakes | undecided |
| Full context (automated turns held) | agent-context-block | agent-context-block-chatter | agent-context-block-chatter | context-block | context-block | n/a |
| Owner notices | agent-owner-error-notice | agent-owner-error-notice | agent-owner-error-notice | subsessions-notice-via-main | undecided | undecided |
| Attachments | agent-inbound-entry | undecided | undecided | subsessions-addressing | web-channel | n/a |
| Permission requests | agent-permissions | agent-permissions | agent-permissions | audience-matrix | audience-matrix | n/a |
| Sub-session start | spawn-on-owners-word | group-subsessions | group-subsessions | audience-matrix | audience-matrix | n/a |
| Cron | agent-cron | cron-mcp-tools | cron-mcp-tools | subsessions-agent | audience-matrix | owner-migration-golden |
| A reply refused twice | reply-undelivered-notice | n/a | reply-undelivered-notice | reply-undelivered-notice | reply-undelivered-notice | reply-undelivered-notice |

Why the legacy column is mostly n/a: a raw DM key is history. The owner's messages run on `dm:`, which `tests/audience-matrix.test.ts` pins. A raw key stays live only while an adoption is deferred, and it then behaves as a private chat.

## Questions for the owner

There are 18 undecided cells. Each is a question with a recommendation, and nothing here decides it in code. When you decide one, write its test, put the file and title in the cell, and remove the question.

### The summoned group

**`new × summoned`: what should the owner's `/new` do when typed in a summoned group?**

- *Today:* it resets the group's own session. The summoned turns run on `dm:`, which is left alone. `tests/audience-session-kinds.test.ts` pins this.
- *Effect:* an owner who types `/new` to start the summoned conversation over is told "New session", and the conversation carries on unchanged.
- *Recommendation:* while a summon is active, have `/new` in that group reply that the conversation is the owner's DM and that `/new` belongs there. Resetting `dm:` from a group chat would surprise the other members as much as the owner.

**`stop × summoned`: should a summoned group's turn be stoppable from the group?**

- *Today:* only the web Stop can stop it, because the web Stop stops whatever runs on `dm:`. The group's members have no Stop.
- *Recommendation:* keep it that way, since Stop is the owner's control. Pin the web Stop stopping a summoned turn.

**`rewind × summoned`: may the owner `/rewind` from a summoned group?**

- *Today:* `/rewind` is refused in any group. Sent from the DM, it rewinds `dm:`, including the summoned turns on it.
- *Recommendation:* keep it that way, and pin the DM-side rewind across a summoned turn.

**Not undecided, but a choice to consider: `lcm_*` on a barred turn.** Compaction during a summoned turn is decided and pinned. The rollup nudge is deferred while a group is summoned in (`lcm/runner.ts`, pinned by `lcm-runner.test.ts`), and a nudge that carries the memory step is dropped if a summon starts. The forced compaction's memory-pass note is held from summoned turns (owner-audience). A summoned group's words are recorded as `from:group`. The one path left is the model calling `lcm_rollup` itself on a summoned turn. That summarises DM history already in the session's context, so it is no audience leak. *Optional:* deny `lcm_rollup` and `lcm_prune` on a barred turn, so only the owner's own turns rewrite the owner's history.

**`attachments × summoned`: should a summoned member's picture reach the owner's DM session?**

- *Today:* it does, as on any turn.
- *Recommendation:* allow it, since the summon is the owner's choice, and pin it.

### The group

**`stop × group`: may the owner stop a group's running turn?**

- *Today:* nothing stops it. The web Stop refuses a group's key (404; one assertion inside a space test, `web-spaces.test.ts`), and no chat command stops a turn.
- *Recommendation:* let the owner stop it from the web, where the group's conversation is already shown read-only, and pin it with a test of its own. The other choice is to decide groups have no Stop and pin the 404 in a test named for it.


**`attachments × group`: should a group's picture or document reach the group's turn?**

- *Today:* it does. No gate depends on the session kind, and no test carries an attachment through to the turn.
- *Recommendation:* allow it, and pin it end to end. The channel journey tests cover the transport.

### The space

**`steer × space`: should a second web message steer into a space's running turn?**

- *Today:* it does, as on the owner's DM. No test covers it.
- *Recommendation:* allow it, and pin it.

**`compaction × space`: who compacts a space?**

- *Today:* the SDK auto-compacts it, because `usesLcmCompact` is false for a space. `lcm_rollup` and `lcm_prune` are not offered.
- *Recommendation:* decide whether a space should get the owner DM's rollups. Until then, pin the SDK compaction.

**`notices × space`: where should a space's held-back failure go?**

- *Today:* to the owner's private chat, labelled as the space's, with no `/rewind` hint (pinned by `tests/audience-session-kinds.test.ts`).
- *Recommendation:* show it in the space's own web feed instead, since the space has no chat. The alternative is to keep the private chat and pin it.

### The owner's DM

**`new × ownerDm`: is `/new` from the owner's DM pinned to reset `dm:`?**

- *Today:* `handleNewCommand` resets whatever key `router.resolve` gives, which is `dm:<owner>`. But the `/new` tests run with no owner configured.
- *Recommendation:* pin it with an owner configured. This is a gap in the tests, not a choice to make.

### The legacy DM key

These matter only while an owner's adoption of a legacy key is deferred.

**`reply-target × legacyDm`**
- *Today:* the reply goes to the chat the owner wrote from. `router.test.ts` checks the key but not the reply target.
- *Recommendation:* pin it.

**`steer × legacyDm`**
- *Today:* it steers like any private chat.
- *Recommendation:* same as `dm:`. Pin it only if adoption stays deferrable.

**`stop × legacyDm`**
- *Today:* the web Stop stops a lone legacy key when there is no `dm:` key.
- *Recommendation:* pin it.

**`commands × legacyDm`**
- *Today:* it gets the owner's DM treatment, gated by chat and sender.
- *Recommendation:* keep it.

**`compaction × legacyDm`**
- *Today:* it uses LCM, as `dm:` does.
- *Recommendation:* keep it.

**`recovery × legacyDm`**
- *Today:* a message cut short on a raw key is never woken. Its interrupted note is still queued on that key, so the key's next turn reads it; nothing runs until someone writes again.
- *Recommendation:* wake it as `dm:` is woken, or finish the adoption at startup so that no raw key is live.

**`usage-limit × legacyDm`**
- *Today:* it is never woken, the same as `dm:`.
- *Recommendation:* keep it.

**`notices × legacyDm`**
- *Today:* a failure goes only to the owner's own handles, labelled as a private chat's.
- *Recommendation:* keep it, and pin it.

## How to add a row or a column

- **A new behaviour:** add a `KindRow` with all six cells.
- **A new session kind:** add it to `KIND_COLUMNS`. The test fails until every row has a cell for it.
