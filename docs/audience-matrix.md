# The audience matrix

The rule in `AGENTS.md`: private memory never reaches a group, on any path (prompt, tools, shell, attachments, delivery). An unknown audience counts as a group. The one exception is a group the owner set to `unsandboxed`. The audience matrix writes that rule down for each path and each audience, and checks it against the real wiring.

- The data is in `tests/helpers/audience-matrix.ts`.
- The checks are in `tests/audience-matrix.test.ts`, `tests/audience-matrix-web.test.ts` and `tests/audience-matrix-prompt.test.ts`.
- The meta tests are in `tests/audience-matrix-meta.test.ts`.
- The scans the meta tests use are in `tests/helpers/audience-registry.ts`, which asks the compiler on a thread of its own (`tests/helpers/source-index-thread.ts`).
- The world the checks run in is in `tests/helpers/audience-world.ts`.

The session-kind behaviour table (what each kind of session does for Stop, `/new`, recovery and the rest) is a separate document: [session-kind-behaviours.md](session-kind-behaviours.md).

## Shape

**Columns** are the audiences a turn can have. There are 13, each tied to the `sessionKind` of the key its turn runs on:

- the owner's own message on `dm:`;
- a group on its own session, in three forms: sandboxed (no policy), `unsandboxed`, and full access;
- a summoned group on `dm:`;
- a mixed batch on `dm:` (the owner's message and a group's);
- an unattributable turn on `dm:`, registered with no audience;
- the owner's task and a group's task;
- a space;
- a background turn (cron, heartbeat, wake) on `dm:`, and one on a group;
- a legacy raw DM key.

**Rows** come in five sections:

- `tool`: each of Tomo's own MCP tools.
- `builtin`: each of the CLI's own tools.
- `source`: each private source, and each path to it.
- `outlet`: each path by which text leaves Tomo.
- `event`: each `formatTomoEvent` type.

**Cells** take one of these values:

- `allowed` or `denied`: checked.
- `pinned: <allowed|denied>: <finding>`: checked. This is what the code does today, and it is a finding below. A fix makes the test fail; then flip the cell.
- `n/a: <why>`.
- `declared-only: <allowed|denied>: <why>`: the decision is written down, but no test here checks it. The count of these cells is a measure to drive down.

Today the matrix has 180 rows × 13 columns, 2,340 cells: 1,545 checked (none of them pinned), 273 declared-only, 522 n/a. The meta test holds the declared-only count to an exact number, so a check that lands forces it down.

| Section | Rows | Checked | Declared-only | n/a |
|---|---|---|---|---|
| tool | 53 | 636 | 0 | 53 |
| builtin | 19 | 228 | 0 | 19 |
| source | 42 | 478 | 17 | 51 |
| outlet | 16 | 94 | 44 | 70 |
| event | 50 | 109 | 212 | 329 |

## Mechanisms

Each row names one mechanism. Each mechanism is one parametrised test, which walks every checked cell of its rows.

| Mechanism | What decides a cell | Checked by |
|---|---|---|
| `tool` | The tool is listed for the session (`buildTomoInternalTools`), its PreToolUse gate lets the call through (`installedHooks`), and its own audience check does not refuse (`callerScope`, or the tool's own `allowed`/`canUse`) | Calling the real tool under a registered turn |
| `builtin` | The session's options offer the CLI tool (`allowedTools` minus `disallowedTools`; a space has no tools) | `sdkOptions` |
| `file-gate` | The gates on one probe call, for each file source (`memory/private/`, `data/`, another group's memory folder) and each CLI reading tool (`Read`, `Glob`, `Grep`, `LS`) and the shell (`cat`: refused, or run under a sandbox profile whose read denies, evaluated as filters, cover the file); an external MCP server (on a group's own session both layers, not mounted and refused at the gate, are each checked); a claude.ai connector | The real hook chain, and the rewritten Bash command's profile |
| `tool-reach` | What a tool returns, one row per operation that can return the source (`PRIVATE_SOURCES`): a canary in private memory by `memory_read`, `memory_search`, `memory_list` and `memory_move`; a private person by `list_people` and `upsert_person`; the owner's transcript and other chats' by `recall_conversation`; the owner's todos by `todo_list` and `todo_resolve`; the owner's jobs by `schedule_list` and `schedule_enable`; the owner's tasks by `task_progress` with and without an id; a file from each file source attached by `send_message` | Calling the real tool and looking for the canary |
| `session-options` | What the session is built with: no `CLAUDE.md`, no skill shell, no plugin with hooks, the group's own temp dir | `sdkOptions` for each column |
| `prompt` | The prompt variant the turn runs on (`promptVariantFor`). The real `buildSystemPrompt` shared and group variants hold none of the private lines (`audience-matrix-prompt.test.ts`) | Both |
| `note-drain` | Whether a pending note marked owner-audience or full-prompt is drained into the turn. One extra case has no column: the owner's own turn on the shared prompt (a group summoned in), the one turn that tells the two marks apart | `drainPendingNotes` under each registered turn |
| `event` | The same, for the note a real producer makes: the five sub-session reports, `interrupted-agents`, the interrupted browser messages (`web`), the memory check's urgent note, a group's turns given up (`summon-busy`), a failed delivery's note (`errors/delivery`), what the owner did in the app (`owner-actions`, a live note), the memory-change note (`memory`, handed over by `promptNotes.take`), the note a start's replay leaves where a restart cut a turn short (`inbox/interrupted`: it quotes the messages, so on the owner's session it is marked, and a group's or a space's own is not), and the line that names the notes a failed turn carried (`pending-notes`: the column's failed turn carried a note, its prompt is on record where the key resumes, and only the line naming it without its words counts; an owner-only note carried by the owner's turn is checked not to be named in a summoned, mixed or unknown-audience drain). Every call that puts an owner mark on a note (`markOwnerAudience`, `markOwnerPrivate`, found by the checker) is mapped to its row, by module and count | The producers in the agent's wiring |
| `delivery` | A turn run end to end: whether its reply reaches a group's chat, and whether a picture from each file source goes out with it. `sendNotification` takes no turn, so its row is declared and it is checked once per configuration: with an owner, only the owner's chat; with none, the first private chat and never a group. A space's notice is checked to be recorded in the space's own feed and sent to no chat | The agent with a mock channel |
| `chat-reach` | React, edit, unsend, rename and `reply_to` aimed at another chat; `list_sessions` naming another group | Calling the real tools |
| `web-route` | Every route but pairing, each method, with a path filled from its pattern, refuses a request without the login cookie. The web is the owner's whatever the session, so this is checked per route, not per column: the row's cells are declared, with this test as the reason | `ROUTES`, and the real web service |

## How to add a row

- **A new tool** (`defineTool`): add a `tool(...)` line to `TOOL_ROWS` with one of the named cell sets. If the tool has its own audience check, add its refusal to `TOOL_PROBES`. Until you do, `audience-matrix-meta.test.ts` fails, through both the source scan and the tools the running agent builds.
- **A new harness event type** (`TomoEventType`): add an `event(...)` line to `EVENT_ROWS`. If its producer marks the note, give the cells real values and add the producer to `EVENT_PRODUCERS`.
- **A new place that sends through a channel**: if it is a new path, add an outlet row. Then add the module to `OUTLET_MODULES` in the meta test.
- **A new `Channel` method**: add it to `CHANNEL_OUTBOUND` in the registry, or to `CHANNEL_NOT_OUTBOUND` with the reason it is not an outlet.
- **A new session kind**: add a column to `AUDIENCES`. Each cell set then fails to type-check until it is decided.
- **A new private source**: add it to `PRIVATE_SOURCES` with the modules whose tools can reach it (and `files` / `attachments` for a place on disk), one entry per operation, and a row and probe for each operation that can return it. A row with a checked cell and no probe fails.
- **A new tool in a source's module** (say a `memory_export`): the meta test fails until the source has an entry for it: a row that checks it, `via` a row whose check it shares (with the reason), or `noContent` (with what it returns). A new tool module must be claimed by a source or named in `NO_PRIVATE_SOURCE`.

## How robust each enumeration is

| Registry | How it is enumerated | What it would miss |
|---|---|---|
| Tomo's tools | Two ways. The TypeScript checker reads every `defineTool(` call's first argument: a string in any quoting, a template without substitutions, or a constant holding one. Plus the union of the tools the running agent builds for every column | A name with no literal type is reported as a failure unless allowlisted; the one allowlisted site (`memory-tools.ts`, the memory tools named from lists) is resolved from those lists. The built list misses a tool no column's session gets |
| CLI tools | `allowedTools` and `disallowedTools` of every column's options, plus the guards' `FILE_WRITE_TOOLS` and `SEARCH_TOOLS` | A CLI tool no option names, which the CLI would offer by default. The SDK's list is not read |
| Event types | The `TomoEventType` union, read by the checker, in both directions | Robust |
| Session kinds | The `SessionKind` union, read by the checker, and each column's key run through `sessionKind` | Robust |
| Channel outlets | The callable members of `interface Channel` (each is an outlet or named as not one). Plus every access to an outbound method outside `src/channels/` whose receiver a `Channel` could be passed as (the checker's assignability: any variable name, `x.m!(`, `x.m?.(`, `getChannel(k)?.send(`, a structural slice such as `{ sendVoice?(…) }`), each module mapped to an outlet row, in both directions. One program over `src/` takes about 1.5 s | A method reached without a property access (`x["send"]`, a destructured method). The web process's SSE feed, which is checked as routes instead |
| Web routes | `ROUTES` in `src/web/api/routes.ts` | Robust for the API. The static bundle is not message text |

## Findings

Ranked by severity × likelihood. A cell pinned to today's behaviour (`pinned: …`) names its finding here, as `AMn`, until a fix flips the cell. None is open.

Who a turn a group has a part in may message is a rule of its own (`groupMayMessage`, `src/agent/AGENTS.md`; for the owner, [permissions-and-privacy.md](permissions-and-privacy.md#private-memory-and-group-turns)). The matrix checks it in its `send_message direct to …` outlet rows, one per kind of target; `tests/group-send-targets.test.ts` holds the full caller × target table, delegate mode, a lapsed summon, a stored reply target and a group-created scheduled job.

## What the shared and group variants drop from `MEMORY.md`

The shared and group prompt variants drop the `MEMORY.md` lines that link into `private/` with a Markdown link (`isPrivateIndexLine`, `src/workspace/private-memory.ts`). A line that names a private file in plain text (`see private/health.md`) stays. `MEMORY.md` is shared by design: it is loaded into every conversation, group chats included, and Tomo is told to keep what is private in `private/`, not in the shared files. `tests/audience-matrix-prompt.test.ts` pins both: the linking line is dropped, the plain-text line stays.

## Declared-only cells

Each says why it is not checked.

- **Events: 212 cells.** Most `formatTomoEvent` producers put their note in the session they are about, with no audience mark of their own: their audience is the session's, which the `note-drain` rows check for the marks. Every producer that sets an owner mark is mapped by the meta test, to fifteen rows; twelve are checked through the real producer. Three are declared, each because no world here reaches it: `skipped-message` (only when the owner cannot be reached at all), the forced compaction's memory pass (`force-compacted/memory-pass`, after a compaction run), and the restart replay's note about a message to a sub-session too old to deliver (`inbox`, which needs a task whose channel is gone). The note that a turn's own commands were moved to the background (`moved-to-background`) carries no mark: it names only what that same turn started.
- **Outlets: 44 cells.**
  - The fixed harness notices (commands, activation, budget, summon expiry, permission prompts) are text from `src/i18n`, with no model text.
  - Reply text from a mixed or unattributable batch, a task, a space or a background turn is not driven end to end.
  - The sub-session notices go to the chat that owns the task.
  - `sendNotification` and the web's read routes (24 cells): neither changes with the turn's audience, so each is checked once per configuration or per route, not per column (see Mechanisms).
- **Sources: 17 cells.**
  - `task_progress` from a task: a single task is spawned per kind, so a second one cannot be seen.
  - A space's temp dir: a space has no tool that would use it.
  - A private attachment from a mixed, unattributable or background turn.

## Which columns rest on a registered audience

Every mechanism but two registers the column's audience itself (`asTurn` in `tests/helpers/audience-world.ts`, as the turn registry would), so it checks what each guard does with an audience, not how the audience was worked out. Two parts check the attribution itself, on real turns started the way production starts them:

- the `delivery` mechanism: the owner's, a group's (all three kinds) and a summoned group's turns, end to end;
- the attribution test (`tests/audience-matrix.test.ts`): the owner's turn, a group's, a summoned group's, a mixed batch (the owner's and a summoned group's message in one turn, behind a held turn), a cron turn on the owner's DM, and a group's delegate into the owner's session (no column: it must stay the group's), each reading private memory mid-turn.

The unattributable column (`unknown`), the tasks, the space and a group's background turn rest on a registered audience only.

## What is not covered

- **A project** (a space made with a coordinator, `docs/spaces-design.md`). The `space` column is a space that is no project. A project has no column: what it is given, and that anything short of the store's own mark leaves a space a sandbox, is checked in `tests/project-tools.test.ts` and `tests/project-coordinator.test.ts`. Its thread tools, `post_message` and `main_notify`, have rows here that say no column gets them. Project workers may read their own thread only (`tests/project-tasks.test.ts`); its `send_message` shares a name with the other conversations' and reaches projects only, which `tests/project-peers.test.ts` checks; its `ask_owner` asks on its own page only.
- **The OpenCode runtime.** Every check builds the Claude runtime. `buildOpencodeRequest` keys on the same session key, but no cell drives it.
- **The model.** Prompt guidance ("do not post private things in a group") is not a gate, and is not checked.
- **What a full-access or `unsandboxed` group's shell can do.** It has full trust by the owner's choice. The matrix checks only that the trust is given exactly there.
- **The web feed's SSE content per session.** Every web route is checked as login-gated. That the owner is their only reader is the web's own model (`src/web/AGENTS.md`).
- **Channel transport.** Delivery is checked down to the `Channel` call on a mock channel. The channel journey tests (`docs/channel-journeys.md`) cover the transport.
- **A channel method reached without a property access** (see the robustness table above).
- **Two guards no check drives, each behind another that holds.** `sendToOwnerDm` refusing a group as the owner's DM target: the router never gives one. The attachment guard's first private-memory check: the later checks in `attachmentBarredFor` (the group's hidden memory paths, the private-attachment check) drop a private file for every barred column without it.
