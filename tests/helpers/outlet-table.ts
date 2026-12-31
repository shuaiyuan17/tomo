// The outlet table (docs/outlets.md): every path by which text or a file
// leaves Tomo for a person, the properties each must hold, and per cell
// whether a test drives it (tests/outlet-property.test.ts), another row's
// check covers it, or it does not apply and why. The maps at the end tie the
// rows to the code: the meta tests scan src/ for every module that sends
// through a channel, writes the conversation record, pushes to a phone,
// publishes a web event or prepares a reply block, and fail for one no row
// claims.

const PROPERTIES = {
  P1: "An attachment tag is acted on only where the model wrote it and the syntax allows it (findAttachmentTags); a tag-shaped line in text the model did not write (an error, a notice) sends no file and reads as words",
  P2: "No bare sentinel reaches a person: no message that is only NO_REPLY or ends on the NO_REPLY a turn closed with, no harness envelope uncut, no fabricated inbound marker unmarked, no CLI record shown as a turn",
  P3: "A third party's error text (an OAuth provider's) never reaches a person: a classified reason in the owner's language does",
  P4: "A file is judged by the audience of the session that sends it: never a private one from a barred turn, and the owner's own turn may send what the owner's policy allows (the Shelf)",
  P5: "What went out as a file reads back as that file in the conversation record (web history, Tomo for iOS), never as its path; what went out as words reads back as words",
  P6: "A group's chat is shown nothing of a private operation: a harness message posted there carries fixed words and codes only, never a path, argument, reason or brief",
} as const;

export type PropertyId = keyof typeof PROPERTIES;
export const PROPERTY_IDS = Object.keys(PROPERTIES) as PropertyId[];

/**
 * `checked`: a probe drives the outlet's real path and asserts the property.
 * `pinned: <finding>: <today>`: a probe asserts today's behaviour, which
 * breaks the property (an open finding in docs/outlets.md); a fix fails the
 * probe, and then the cell flips to `checked`.
 * `via <outlet> <property>: <why>`: the text is finalised by the same code as
 * that checked cell, which the registry scans hold.
 * `n/a: <why>`.
 */
type Cell = "checked" | `pinned: ${string}: ${string}` | `via ${string} ${PropertyId}: ${string}` | `n/a: ${string}`;

export interface OutletRow {
  id: string;
  what: string;
  /** Where its text is finalised, and the steps it passes there. */
  finalised: string;
  cells: Record<PropertyId, Cell>;
}

const NO_FILE = "n/a: carries no file";
const OWNER_ONLY = "n/a: shown to the owner only (web login, audience matrix web-route row)";
const NOT_ERROR = "n/a: model text or fixed text, no error of a third party";
const NOT_GROUP = "n/a: not a harness message posted to a group";

export const OUTLETS: OutletRow[] = [
  {
    id: "reply",
    what: "A turn's reply blocks in a chat (Telegram, iMessage), the delegate and restate turns included",
    finalised: "LiveSession.shipBlock, or TurnRunner for a whole response the sink sent none of (its blocks each shaped like the CLI's error line, or a response that never had blocks) → prepareReplyBlock (scaffold cut, trimBlock keeping a first line indented as code, NO_REPLY block dropped, marker advisory, cut-off mark) → DeliveryPipeline (findAttachmentTags, blockPrivateMedia / attachmentBarred, caption split)",
    cells: { P1: "checked", P2: "checked", P3: NOT_ERROR, P4: "checked", P5: "checked", P6: "n/a: the turn's own words; where a reply may land is the audience matrix's delivery row" },
  },
  {
    id: "reply-error",
    what: "A failed turn's error: alone, or under the reply it cut short",
    finalised: "TurnRunner.handleThrownError / endOnErrorResponse / deliverCutOffReply, DeliveryPipeline and BackgroundTurns for error-shaped responses: formatVisibleError (prefix, the short message)",
    cells: {
      P1: "checked",
      P2: "n/a: an error is never a sentinel; a NO_REPLY line inside an error is the error's own text and never silences the reply",
      P3: "n/a: the API's and the CLI's own error line is shown on purpose, under the translated prefix (formatVisibleError)",
      P4: NO_FILE,
      P5: "checked",
      P6: NOT_GROUP,
    },
  },
  {
    id: "web-live",
    what: "The web channel's live blocks (block, block-retract events) in the browser and Tomo for iOS",
    finalised: "WebChannel.deliver → fileAttachment → OutgoingMediaStore.file (isPrivate: webAttachmentRefused by the sending session's bar; filing the copy is the send)",
    cells: { P1: "checked", P2: "checked", P3: NOT_ERROR, P4: "checked", P5: "n/a: the live view is what went out; P5 is about reading it back", P6: "n/a: the web channel has no groups of its own" },
  },
  {
    id: "history",
    what: "The conversation record as people read it: the workspace transcript through the web history API, and the SDK transcript through the tools API (browser, Tomo for iOS)",
    finalised: "the writers (DeliveryRouting.appendAssistantRecord, TurnRunner.runDelivery's record, the direct-send and notice records with their [proactive] marker) and the readers (WebData.history → OutgoingMediaStore.rewrite past SEND_MARKER; readSessionTools → turnStart)",
    cells: { P1: "checked", P2: "checked", P3: NOT_ERROR, P4: "checked", P5: "checked", P6: "n/a: a group's history is the owner's read-only view" },
  },
  {
    id: "push",
    what: "A notification on the owner's phone (Tomo for iOS)",
    finalised: "Doorbell (arrived, recorded, pushReply: extractAttachments cleanText; a space's feed: SpaceFeed, the text its outlet was handed) → PushBell.ring → PushService.push body",
    cells: { P1: "checked", P2: "checked", P3: NOT_ERROR, P4: NO_FILE, P5: "n/a: a notification is not read back", P6: "n/a: the owner's phone only" },
  },
  {
    id: "send-direct",
    what: "send_message in direct mode, to the owner or a group; a project's post, to its own feed",
    finalised: "ProactiveSendService.sendToSession: prepareToolText (the scaffold cut, NO_REPLY alone silent), the marker guard, findAttachmentTags with the caller's bar, then the record [proactive] <text>; postToFeed: the same cut and guard, the record is the delivery, a file is the web view's copy (judged by OutgoingMediaStore.file)",
    cells: {
      P1: "checked",
      P2: "checked",
      P3: NOT_ERROR,
      P4: "checked",
      P5: "checked",
      P6: "n/a: the model's own words; which chats a group's turn may message is the audience matrix's (groupMayMessage)",
    },
  },
  {
    id: "chat-actions",
    what: "edit_message, react_to_message, unsend_message, rename_group_chat on a message or chat Tomo is in",
    finalised: "ProactiveSendService.editSentMessage (prepareToolText, the marker guard) / renameGroupChat (prepareToolText; a marker-shaped title refused) / reactToMessage and unsendMessage (no text: a reaction is one of six names)",
    cells: {
      P1: "n/a: an edit goes out as text only; no channel reads tags in an edit",
      P2: "checked",
      P3: NOT_ERROR, P4: NO_FILE, P5: "n/a: edits and reactions are not recorded", P6: "n/a: which chat a barred turn may act in is the audience matrix's chat-reach row",
    },
  },
  {
    id: "background",
    what: "Cron jobs, heartbeats, wakes, and the turns the CLI starts on its own (a background task's report) to their chat; a space's to its own feed",
    finalised: "BackgroundTurns (isSilentReply and isAgentErrorResponse per block) → DeliveryPipeline.createBlockSender (blockPrivateMedia by the session's key); a space's: the same sender into SpaceFeed's outlet, the record is the delivery, a file is the web view's copy (WebChannel.mirrorMedia, judged by OutgoingMediaStore.file)",
    cells: {
      P1: "via reply P1: the same DeliveryPipeline reads the tags",
      P2: "checked",
      P3: NOT_ERROR,
      P4: "checked",
      P5: "via reply P5: the same mirror and record",
      P6: NOT_GROUP,
    },
  },
  {
    id: "opencode",
    what: "The OpenCode runtime's reply blocks and errors",
    finalised: "OpencodeSession → prepareBlock (= prepareReplyBlock, opencode-wiring.ts) → the same TurnRunner sink and DeliveryPipeline",
    cells: {
      P1: "via reply P1: prepareReplyBlock and the same DeliveryPipeline",
      P2: "via reply P2: prepareReplyBlock",
      P3: NOT_ERROR,
      P4: "via reply P4: the same DeliveryPipeline",
      P5: "via reply P5: the same TurnRunner record",
      P6: NOT_GROUP,
    },
  },
  {
    id: "owner-notices",
    what: "Notices to the owner: sendNotification, notifyOwner, error notices, MCP sign-in, credential and takeover prompts; a space's in its own feed",
    finalised: "OwnerNotices.deliver (tags defused, the doorbell's route, the record [proactive] <text>), OwnerNotices.tellSpace (tags defused) → SpaceFeed.post (the space's record [proactive] <text>); text from the owner's catalog (OwnerText) with parameters",
    cells: {
      P1: "checked",
      P2: "n/a: catalog text frames every parameter; no notice is a bare parameter",
      P3: "checked",
      P4: NO_FILE,
      P5: "checked",
      P6: "n/a: never sent to a group (audience matrix: sendNotification row)",
    },
  },
  {
    id: "chat-notices",
    what: "Harness notices in the chat they answer: command replies, activation, budget, summon expiry, permission prompts",
    finalised: "AgentCommands, InboundDispatcher, InboundTurns, store wiring, sub-session /s replies, PermissionBroker.post (permissionGroupText / permissionOwnerText)",
    cells: { P1: "n/a: catalog text, sent without reading tags", P2: "n/a: catalog text", P3: "checked", P4: NO_FILE, P5: "n/a: not recorded in the conversation", P6: "checked" },
  },
  {
    id: "subsession-notices",
    what: "A sub-session's notices to the chat that owns it",
    finalised: "SubsessionsWiring noticeToScope / noticeOwner: catalog text (task id, title)",
    cells: {
      P1: "n/a: catalog text, sent without reading tags", P2: "n/a: catalog text", P3: "n/a: catalog text", P4: NO_FILE, P5: "n/a: not recorded in the conversation",
      P6: "n/a: a group's task is told only in that group, by its own id and title",
    },
  },
  {
    id: "voice",
    what: "A spoken reply's audio",
    finalised: "voiceReply (voice/reply.ts): Tomo's own file under data/, filed as harness-made",
    cells: { P1: "n/a: audio Tomo made, no tag", P2: "n/a: spoken from the text the chat showed", P3: NOT_ERROR, P4: "n/a: Tomo's own file, never one the model named", P5: "n/a: recorded as harness-made audio", P6: NOT_GROUP },
  },
  {
    id: "web-feed",
    what: "The web feed's other events: tool lines, turn status, suggestions, tasks, compaction, cards (permission, credential, takeover), Home",
    finalised: "WebChannel publishes (publishQuietly), HomeService.emit",
    cells: {
      P1: "n/a: status, not a message; no reader acts on tags",
      P2: "n/a: shown to the owner only (web login), as a log: a task's own words in the task panel (task_reply, task_ask) are its record, as written; what a task says reaches a chat only through the main session's reply (reply P2)",
      P3: OWNER_ONLY, P4: NO_FILE, P5: "n/a: not recorded", P6: OWNER_ONLY,
    },
  },
  {
    id: "shelf",
    what: "The Shelf (<workspace>/shelf/): files Tomo made for the owner",
    finalised: "the web routes under /api/v1/shelf (login-gated)",
    cells: { P1: "n/a: files, not text", P2: "n/a: files, not text; a title is read from the file itself, shown to the owner only", P3: "n/a: files, not text", P4: OWNER_ONLY, P5: "n/a: files, not text", P6: OWNER_ONLY },
  },
  {
    id: "watch",
    what: "tomo watch and the log: the owner's own terminal",
    finalised: "watchBus events, the logger",
    cells: {
      P1: "n/a: diagnostics; nothing acts on tags there",
      P2: "n/a: diagnostics, shown raw on purpose (the TUI shows a closing NO_REPLY's text so housekeeping stays readable)",
      P3: "n/a: diagnostics; logs are not translated (AGENTS.md); provider text kept out of the log is the OAuth module's own test",
      P4: NO_FILE, P5: "n/a: not a conversation", P6: "n/a: the owner's terminal",
    },
  },
];

/** Every module outside src/channels/ that calls an outbound `Channel` method, and the rows its sends belong to. */
export const CHANNEL_MODULES: Record<string, string[]> = {
  "agent/delivery-pipeline.ts": ["reply", "background", "opencode"],
  "agent/turn-runner.ts": ["reply-error"],
  "voice/reply.ts": ["voice"],
  "agent/proactive-send.ts": ["send-direct", "chat-actions"],
  "agent/owner-notices.ts": ["owner-notices"],
  "agent/doorbell.ts": ["push", "owner-notices"],
  "agent/delivery-routing.ts": ["owner-notices"],
  "agent/agent-parts.ts": ["owner-notices"],
  "agent/mcp-auth-prompts.ts": ["owner-notices"],
  "credentials/broker.ts": ["owner-notices"],
  "credentials/capture.ts": ["owner-notices"],
  "agent/commands.ts": ["chat-notices"],
  "agent/inbound-dispatcher.ts": ["chat-notices"],
  "agent/inbound-turns.ts": ["chat-notices"],
  "agent/store-wiring.ts": ["chat-notices"],
  "agent/subsessions/owner-routing.ts": ["chat-notices"],
  "permissions/broker.ts": ["chat-notices"],
  "agent/subsessions/wiring.ts": ["subsession-notices"],
};

/** Every module that appends to the conversation record (`SessionStore.append`): what people read back through `history`. */
export const RECORD_WRITERS: Record<string, string> = {
  "agent.ts": "a message typed in tomo watch: the owner's own words",
  "agent/agent-parts.ts": "the notice record and the direct-send record, each `[proactive] <text>`",
  "agent/space-feed.ts": "a space's notice record, `[proactive] <text>`, in its own conversation",
  "agent/delivery-routing.ts": "every turn's assistant record (appendAssistantRecord)",
  "agent/inbound-transcript.ts": "inbound messages: people's own words, never Tomo's",
};

/** Every module that pushes to a phone (`PushService.push`). */
export const PUSH_SENDERS: Record<string, string> = {
  "agent/push-bell.ts": "push",
};

/** Every module that prepares a reply block for the wire (`prepareReplyBlock`). */
export const BLOCK_PREPARERS: Record<string, string> = {
  "agent/live-session.ts": "reply",
  "agent/opencode-wiring.ts": "opencode",
  "agent/turn-runner.ts": "reply",
};

/** Every web event type (`WebEvent` in src/web/protocol.ts): the row that covers it. */
export const WEB_EVENTS: Record<string, string> = {
  block: "web-live",
  "block-retract": "web-live",
  request: "web-feed",
  reaction: "chat-actions",
  tool: "web-feed",
  "tool-pictures": "web-feed",
  turn: "web-feed",
  typing: "web-feed",
  suggestion: "web-feed",
  tasks: "web-feed",
  subsessions: "web-feed",
  compact: "web-feed",
  cron: "web-feed",
  settings: "web-feed",
  invalidate: "web-feed",
  "rate-limit": "web-feed",
  "permission-requests": "web-feed",
  "credential-request": "web-feed",
  takeovers: "web-feed",
  decision: "web-feed",
  home: "web-feed",
  "home-status": "web-feed",
  "home-look": "web-feed",
};

/** `<outlet> × <property>` for each cell a probe must exist for: checked and pinned. */
export function probedCells(rows: readonly OutletRow[] = OUTLETS): string[] {
  return rows.flatMap((row) => PROPERTY_IDS.filter((p) => row.cells[p] === "checked" || row.cells[p].startsWith("pinned: ")).map((p) => `${row.id} × ${p}`));
}

/** Cells that are malformed, and `via` cells that name no checked cell. */
export function undecidedCells(rows: readonly OutletRow[] = OUTLETS): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return rows.flatMap((row) => {
    const keys = Object.keys(row.cells);
    const stray = keys.filter((k) => !(PROPERTY_IDS as string[]).includes(k)).map((k) => `${row.id} × ${k}: no such property`);
    return [...stray, ...PROPERTY_IDS.flatMap((p) => {
      const cell = row.cells[p] as string | undefined;
      if (cell === undefined) return [`${row.id} × ${p}: missing`];
      if (cell === "checked") return [];
      if (/^n\/a: \S/.test(cell)) return [];
      if (/^pinned: OP\d+: \S/.test(cell)) return [];
      const via = /^via (\S+) (P\d): \S/.exec(cell);
      if (via) return byId.get(via[1]!)?.cells[via[2] as PropertyId] === "checked" ? [] : [`${row.id} × ${p}: via a cell that is not checked`];
      return [`${row.id} × ${p}: undecided (${cell})`];
    })];
  });
}
