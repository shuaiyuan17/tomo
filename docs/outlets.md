# Outlets

Every path by which text or a file leaves Tomo for a person, the properties each must hold, and the test that drives each one. Defects of one kind kept escaping here: something that must never leave Tomo was stopped at the outlet where it was found, and went on leaving through another. So each property is stated once and checked at every outlet.

- The table: `tests/helpers/outlet-table.ts`.
- The checks and the meta tests: `tests/outlet-property.test.ts`. One test per cell, named `<outlet> × <property>`.

**The rule.** A new outlet adds its row, and decides every property for it. A new sanitising step goes where the text is finalised for every outlet that carries it, not at the call site that showed the defect, and the cells it makes true become `checked`.

## Properties

| | Property |
|---|---|
| P1 | An attachment tag is acted on only where the model wrote it and the syntax allows it (`findAttachmentTags`: capitals, opening a line at most three spaces in, outside code, an absolute path to a file; [where the path ends](#where-an-attachment-path-ends)). A tag-shaped line in text the model did not write (an error, a notice) sends no file, and reads as words. |
| P2 | No bare sentinel reaches a person: no message that is only `NO_REPLY` or ends on the `NO_REPLY` a turn closed with, no harness envelope uncut (the scaffold filter), no fabricated inbound marker unmarked (the marker guard), no record of the CLI's own (its interruption note) shown as a turn. |
| P3 | A third party's error text (an OAuth provider's) never reaches a person; a classified reason in the owner's language does. The API's and the CLI's own error line is shown on purpose, under Tomo's translated prefix. |
| P4 | A file is judged by the audience of the session that sends it: never a private one from a barred turn, at any outlet that carries files; and the owner's own turn may send what the owner's policy allows (the Shelf), at every such outlet. |
| P5 | What went out as a file reads back as that file in the conversation record (web history, Tomo for iOS), never as its path; what went out as words reads back as words. |
| P6 | A group's chat is shown nothing of a private operation: a harness message posted there carries fixed words and codes only, never a path, an argument, a reason or a brief. |

## Where an attachment path ends

One rule, in `findAttachmentTags` (`src/agent/text-utils.ts`), for `MEDIA:` and for a `STICKER:` path:

1. In quotes, at the closing quote (`\"` is a quote in the name).
2. Unquoted, at the end of the line, when the whole rest of the line names a file that is there: a name with spaces. This wins over a file named by the first word alone.
3. Otherwise at the first whitespace; what follows is words. When that names no file either, the line is words.

Rules 2 and 3 need the disk, and the file may be gone when the record is read. So the sender settles it for each block as it goes out (`quoteBareTags`): an unquoted path whose end the words alone do not give is put in quotes, in what is sent and in what is recorded, and every later reader (`UNSEEN`) takes the same path. A turn's joined record holds each block as it was settled (`recordBlocks`). A record without the quotes goes by its words: a line is one path only when it plainly is (`ONE_PATH`: a word with no extension, then one word ending in a picture's, a video's or a PDF's); anything else is a path and words.

A path the turn may not read is never looked for. It is judged by the rules' own candidates, each as the whole path that would be opened, and withheld whether or not it is there: the whole line, unless its first word has an extension (then what follows is a caption). One check says so for the send, the record and the note about text that was not delivered (`attachableIn`). `tagShapedValues`, the guard over a whole `send_message`, gives both candidates of an unquoted path, so it holds every value `findAttachmentTags` can give (`tests/attachment-paths-with-spaces.test.ts`).

## The table

A cell is `checked` (a probe drives the outlet's real path with adversarial input and asserts the property at what left), `pinned` (a probe asserts today's behaviour, which breaks the property: an open finding below; a fix fails the test, and the cell flips), `via` another row's checked cell (the same code finalises the text, which the scans hold), or `n/a` with the reason (in the table file).

| Outlet | Finalised in | P1 | P2 | P3 | P4 | P5 | P6 |
|---|---|---|---|---|---|---|---|
| `reply`: a turn's reply blocks in a chat | `prepareReplyBlock` (each block, and a whole response the sink sent none of: `TurnRunner`), `DeliveryPipeline` | checked | checked | n/a | checked | checked | n/a |
| `reply-error`: a failed turn's error, alone or under the cut-off reply | `formatVisibleError` (tags defused), `TurnRunner` | checked | n/a | n/a | n/a | checked | n/a |
| `web-live`: the web channel's live blocks | `WebChannel.deliver`, `OutgoingMediaStore.file` | checked | checked | n/a | checked | n/a | n/a |
| `history`: the record through the history and tools APIs | the record writers; `OutgoingMediaStore.rewrite`, `readSessionTools` | checked | checked | n/a | checked | checked | n/a |
| `push`: a notification on the owner's phone | `Doorbell`, `PushBell`, `SpaceFeed`; a reply's from the copy the chat was handed (`TurnRunner`) | checked | checked | n/a | n/a | n/a | n/a |
| `send-direct`: `send_message` direct; a project's `post` and `ask_owner` to its own feed | `prepareToolText`, `ProactiveSendService.sendToSession`, `postToFeed` | checked | checked | n/a | checked | checked | n/a |
| `chat-actions`: edit, react, unsend, rename | `prepareToolText`, `ProactiveSendService` | n/a | checked | n/a | n/a | n/a | n/a |
| `background`: cron, heartbeats, wakes, turns the CLI starts; a space's to its own feed | `BackgroundTurns`, `DeliveryPipeline`, `SpaceFeed` | via reply | checked | n/a | checked | via reply | n/a |
| `opencode`: the OpenCode runtime's blocks | `prepareReplyBlock` (opencode-wiring), the same sink | via reply | via reply | n/a | via reply | via reply | n/a |
| `owner-notices`: notices to the owner, a space's in its own feed | `OwnerNotices.deliver`, `OwnerNotices.tellSpace` (tags defused), `SpaceFeed.post` | checked | n/a | checked | n/a | checked | n/a |
| `chat-notices`: harness notices in the chat they answer | commands, `PermissionBroker.post` | n/a | n/a | checked | n/a | n/a | checked |
| `subsession-notices`: a task's notices to its chat | sub-session wiring | n/a | n/a | n/a | n/a | n/a | n/a |
| `voice`: a spoken reply's audio | `voice/reply.ts` | n/a | n/a | n/a | n/a | n/a | n/a |
| `web-feed`: tool lines, status, suggestions, cards, Home | `WebChannel` publishes, `HomeService` | n/a | n/a | n/a | n/a | n/a | n/a |
| `shelf`: files Tomo made for the owner | the Shelf routes | n/a | n/a | n/a | n/a | n/a | n/a |
| `watch`: `tomo watch` and the log | the watch bus, the logger | n/a | n/a | n/a | n/a | n/a | n/a |

In all, 16 outlets × 6 properties: 27 checked, 0 pinned, 6 via another row, 63 n/a.

The probes use generated inputs where a parser decides: a tag at a line's start (zero to three spaces, quoted or bare, after words or a list) against ten shapes that are not a tag (mid-line, lower and title case, four spaces in, fenced, a code span, quoted, a full-width colon, a zero-width space before it, a relative path); a tag placed in a reply block (first line or after blank lines, words, a list or a quote; zero to six spaces or a tab in; fenced or not), where a file must go exactly when the syntax's own statement (`tests/helpers/tag-placements.ts`: a line's start, at most three spaces in, outside a fence) says it is a tag; `NO_REPLY` in three cases with odd spacing, alone, after a reply, after a tool call; each kind of line the scaffold filter cuts, after words, in a direct send, an edit, a group's title and a reply's push; a line shaped like an inbound message's stamp in a reply's push, the reply closed on `NO_REPLY` or not; a reply sent whole (its blocks each shaped like the CLI's error line, or a response that never had blocks) with a stamp-shaped line, harness framing or `NO_REPLY`, in the chat and in its push; the CLI's interruption note in both forms, as a string or a block, padded.

## How the rows are held to the code

The meta tests read `src/` with the TypeScript checker (`tests/helpers/audience-registry.ts`, `SourceIndex`) and fail, in both directions, for:

| Registry | What it finds | What it would miss |
|---|---|---|
| `CHANNEL_MODULES` | Every module outside `src/channels/` that calls an outbound `Channel` method on anything a channel could be passed as | A method reached without a property access (`x["send"]`, a destructured method) |
| `RECORD_WRITERS` | Every module that calls `append` on a `SessionStore` (or a slice of one) | The same |
| `PUSH_SENDERS` | Every module that calls `push` on a `PushService` | The same |
| `BLOCK_PREPARERS` | Every call of `prepareReplyBlock` | A call through another name |
| `WEB_EVENTS` | Every member of the `WebEvent` union, by its `type` | An event published outside that type |

## Open findings

None. A probe that finds a property broken pins today's behaviour and names the finding here (`OPn`), until a fix flips it.

## Questions for the owner

None. Where the right behaviour is a decision, a test named after the question (`OQn`, in `tests/outlet-property.test.ts`, "questions for the owner") pins what the code does today, so the decision flips that test; then the question leaves this list.

## Observed, not counted as defects

- **The owner's attachments are judged more strictly on the web than in a chat.** The web's copy refuses Tomo's home outside the workspace and sign-in folders even on the owner's own turn; the chat outlets do not. The owner's own turn is not barred, so nothing private reaches another audience; the web is the stricter of the two.

## What is not covered

- **The OpenCode runtime** is held by the scan (its blocks go through `prepareReplyBlock` and the same sink), not driven.
- **Transport and rendering.** Checked down to the `Channel` call, the web event and the history API's answer. The channel journeys cover the transport (`docs/channel-journeys.md`); the browser's own reading of a block (its quote of a reply, the `MEDIA:web:` token) is the browser tests'.
- **The model.** Whether it writes a tag it should not is its judgement; the properties are about what Tomo does with what it wrote.
