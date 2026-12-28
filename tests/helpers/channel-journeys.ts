import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { raw } from "../../src/i18n/index.js";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK, mockConfig } from "./agent-mocks.js";
import { replyTo, scriptedSdk, type ScriptStep, type TurnScript } from "./scripted-sdk.js";
import { PNG_BYTES } from "./fake-imsg.js";
import { IM, OWNER, OWNER_KEY, TG, type ChannelName, type JourneyHarness, type JourneyOptions, type Landed } from "./channel-journey-harness.js";
import type { Msg } from "./ingress-harness.js";

/**
 * The channel journeys (docs/channel-journeys.md): what one person does in a
 * chat app and what must come out the other end, each written once against a
 * channel-neutral `ChannelSide` and run on every channel it applies to by
 * tests/channel-journeys-<channel>.test.ts. A journey says, for each channel
 * (Telegram, iMessage, web), how it is covered: run here, run by a browser
 * e2e file, or not applicable / not covered and why. The meta test
 * (tests/channel-journeys-coverage.test.ts) refuses a journey or a channel
 * without that decision, and a doc table out of step with it.
 */

type AttachmentKind = "photo" | "pdf" | "video";

/** What each attachment kind is: its bytes, name and type. */
const ATTACHMENTS: Record<AttachmentKind, { bytes: Buffer; name: string; mime: string }> = {
  photo: { bytes: PNG_BYTES, name: "route.png", mime: "image/png" },
  pdf: { bytes: Buffer.from("%PDF-1.4\n% journey\n"), name: "plan.pdf", mime: "application/pdf" },
  video: { bytes: Buffer.from("\u0000\u0000\u0000\u0018ftypmp42 journey video bytes"), name: "send.mp4", mime: "video/mp4" },
};

/** One chat app as a journey drives it, over the harness's fake transport. */
export interface ChannelSide {
  name: ChannelName;
  ownerChat: string;
  groupChat: string;
  /** The provider's text limit per message (the channel chunks above it). */
  textLimit: number;
  owner(text: string): Msg;
  stranger(text: string): Msg;
  /** In the allowlisted group (or the other one), addressed to Tomo or not, from a friend or the owner. */
  group(text: string, opts?: { addressed?: boolean; unlisted?: boolean; fromOwner?: boolean }): Msg;
  /** A slash command typed in the owner's DM or the allowlisted group, by the owner. */
  command(name: string, where: "dm" | "group", args?: string): void;
  /** The owner sends a picture (a PNG), a PDF, or a video (which the model cannot take inline: kept by path) in their DM. */
  attachment(kind: AttachmentKind, caption: string): Msg;
  /** The transport refuses the next `times` text sends: "refused" proves nothing went out, "ambiguous" may have, "busy" asks to wait. */
  failSends(fault: "refused" | "ambiguous" | "busy", times?: number): void;
  /** The inbound side breaks once (Telegram: a getUpdates network error; iMessage: the watch child dies), and heals after its back-off. */
  breakInbound(): void;
  /** The back-off after `breakInbound`. */
  inboundBackoffMs: number;
  /** How long a "busy" refusal makes the re-send wait (Telegram: the 429's retry_after; imsg: none, the channel restarts its mutation child and sends again at once). */
  busyWaitMs: number;
  landedIn(chatId: string): Landed[];
  /** The transport has been told `m` is handled (Telegram: its update confirmed by a later offset; iMessage: the watch cursor past its row). */
  acked(m: Msg): boolean;
  /** The owner reacts with a thumbs-up to a message in their DM. */
  ownerReacts(to: Landed): void;
}

interface JourneyCtx {
  h: JourneyHarness;
  side: ChannelSide;
  /** The other chat app, for journeys that cross them. */
  other: ChannelSide;
}

type JourneyRun = (ctx: JourneyCtx) => Promise<void>;
type ChannelCell = JourneyRun | { notApplicable: string };
/** A browser e2e file covering it (`file`, and the test's title when one test does), or why not. */
type WebCell = { e2e: string; test?: string } | { notCovered: string } | { notApplicable: string };

export interface Journey {
  id: string;
  title: string;
  telegram: ChannelCell;
  imessage: ChannelCell;
  web: WebCell;
  /** Harness options for this journey (config, imsg capabilities). */
  options?: JourneyOptions;
}

export const JOURNEY_CHANNELS = ["telegram", "imessage", "web"] as const;

export function sideOf(h: JourneyHarness, name: ChannelName): ChannelSide {
  if (name === "telegram") {
    return {
      name,
      ownerChat: String(TG.ownerChat.id),
      groupChat: String(TG.group.id),
      textLimit: 4096,
      owner: (text) => h.telegramOwner(text),
      stranger: (text) => h.telegramStranger(text),
      group: (text, opts = {}) => h.telegramGroup(text, { mention: opts.addressed ?? true, ...(opts.unlisted ? { chat: TG.otherGroup } : {}), ...(opts.fromOwner ? { from: OWNER.telegram } : {}) }),
      command: (cmd, where, args) => { h.tg.text(where === "dm" ? TG.ownerChat : TG.group, OWNER.telegram, `/${cmd}${args ? ` ${args}` : ""}`); },
      attachment: (kind, caption) => {
        const fileId = `file-${kind}-${h.telegram.messageId()}`;
        const { bytes, name, mime } = ATTACHMENTS[kind];
        h.telegram.addFile(fileId, `files/${fileId}/${name}`, bytes);
        const u = kind === "photo"
          ? h.tg.photo(TG.ownerChat, OWNER.telegram, fileId, caption)
          : h.tg.document(TG.ownerChat, OWNER.telegram, fileId, { file_name: name, mime_type: mime, file_size: bytes.length }, caption);
        return noteOwner(h, "telegram", String((u.message as { message_id: number }).message_id), String(TG.ownerChat.id), caption);
      },
      failSends: (fault, times = 1) => {
        // A 4xx is a definite refusal (nothing sent); the fake makes it pass after `times`, which a real one would not.
        if (fault === "refused") h.telegram.fail("sendMessage", { error_code: 403, description: "Forbidden: bot was blocked by the user" }, times);
        else if (fault === "busy") h.telegram.fail("sendMessage", { error_code: 429, description: "Too Many Requests: retry after 3", retry_after: 3 }, times);
        else h.telegram.fail("sendMessage", { network: "lostResponse" }, times);
      },
      breakInbound: () => { h.telegram.fail("getUpdates", { network: "before" }); },
      inboundBackoffMs: 3_000,
      busyWaitMs: 3_000,
      landedIn: (chatId) => h.landed().filter((l) => l.channel === "telegram" && l.chatId === chatId),
      acked: (m) => !h.telegram.unconfirmedMessages().includes(Number(m.id)),
      ownerReacts: (to) => { h.tg.reaction(TG.ownerChat, OWNER.telegram, Number(to.id), "👍"); },
    };
  }
  return {
    name,
    ownerChat: IM.ownerDm,
    groupChat: IM.group,
    textLimit: 4000,
    owner: (text) => h.imsgOwner(text),
    stranger: (text) => h.imsgStranger(text),
    group: (text, opts = {}) => h.imsgGroup(text, { ...(opts.unlisted ? { chatGuid: IM.otherGroup } : {}), ...(opts.fromOwner ? { sender: OWNER.imessage } : {}) }),
    command: (cmd, where, args) => {
      h.imsg.receive({ chatGuid: where === "dm" ? IM.ownerDm : IM.group, sender: OWNER.imessage, senderName: "Olive", text: `/${cmd}${args ? ` ${args}` : ""}` });
    },
    attachment: (kind, caption) => {
      const dir = join(h.home, "Library", "Messages", "Attachments", String(readdirSync(join(h.home), { recursive: true }).length));
      mkdirSync(dir, { recursive: true });
      const { bytes, name, mime } = ATTACHMENTS[kind];
      const path = join(dir, name);
      writeFileSync(path, bytes);
      return h.imsgOwner(caption, { attachments: [{ path, mimeType: mime, transferName: name, totalBytes: bytes.length }] });
    },
    failSends: (fault, times = 1) => {
      if (fault === "refused") h.imsg.fail("send", { code: -32000, message: "send failed: Messages is not signed in" }, times);
      else if (fault === "busy") h.imsg.fail("send", { code: -32004, message: "Mutation lane blocked" }, times);
      else h.imsg.fail("send", "sentThenDie", times);
    },
    breakInbound: () => {
      const watch = h.current.imessage as unknown as { rpc: { watch: { child: { emit: (ev: string, ...a: unknown[]) => void } } | null } };
      watch.rpc.watch?.child.emit("exit", 1, null);
    },
    inboundBackoffMs: 1_000,
    busyWaitMs: 0,
    landedIn: (chatId) => h.landed().filter((l) => l.channel === "imessage" && l.chatId === chatId),
    acked: (m) => (h.imsgCursor() ?? 0) >= Number(h.chatDb.row(m.id)?.ROWID ?? Infinity),
    ownerReacts: (to) => { h.imsg.receive({ chatGuid: IM.ownerDm, sender: OWNER.imessage, senderName: "Olive", text: "", reaction: { kind: "like", reactedTo: to.id, add: true } }); },
  };
}

function noteOwner(h: JourneyHarness, channel: ChannelName, id: string, chatId: string, text: string): Msg {
  const m: Msg = { channel, id, chatId, text, senderId: channel === "telegram" ? String(OWNER.telegram.id) : OWNER.imessage, senderName: "Olive", key: OWNER_KEY };
  h.sent.push(m);
  return m;
}

/** The texts that landed in a chat. */
const textsIn = (side: ChannelSide, chatId: string): string[] => side.landedIn(chatId).map((l) => l.text);

/** Nothing of `m` is anywhere: no inbox row, no transcript line, no prompt, nothing sent. */
function expectNothingOf(h: JourneyHarness, m: Msg): void {
  const disk = h.disk();
  expect(disk.rows.map((r) => r.msgId)).not.toContain(m.id);
  for (const [stem, lines] of disk.transcripts) expect(lines.map((l) => l.content).join("\n"), stem).not.toContain(m.text);
  expect(scriptedSdk.queries.flatMap((q) => q.inputs.map((i) => i.text)).join("\n")).not.toContain(m.text);
}

/** A turn that answers as the scripted default does (`re:<prompt>`, which the ingress checker reads as the answer), then `more`. */
const answers = (...more: ScriptStep[]): TurnScript => (prompt) => [{ text: replyTo(prompt) }, ...more];

/** The answer `answers` gives to the `n`th prompt on `key`. */
const answerTo = (h: JourneyHarness, key: string, n: number): string => replyTo(h.prompts(key)[n] ?? "");

const lastUserLine = (h: JourneyHarness, key: string): string | undefined => h.transcript(key).filter((l) => l.role === "user").at(-1)?.content;

/* ------------------------------------------------------------------------ */

const dmSingleBlock: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script(answers());
  const m = side.owner("is the crag dry?");
  await h.idle();
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(m.text)]);
  const answer = answerTo(h, OWNER_KEY, 0);
  expect(textsIn(side, side.ownerChat)).toEqual([answer]);
  // One session for the owner, the message as typed and the reply as sent.
  expect(h.transcript(OWNER_KEY).map((l) => [l.role, l.content])).toEqual([["user", m.text], ["assistant", answer]]);
  expect(h.check()).toEqual([]);
};

const dmMultiBlock: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("blocks in its own words");
  scriptedSdk.script([{ text: "First, the weather." }, { tool: "Bash", input: { command: "true" } }, { toolResult: "ok" }, { text: "Then, the plan." }, { result: "success" }]);
  side.owner("weather and plan?");
  await h.idle();
  // Each block ships as it closes, in model order, as its own message; the transcript keeps the turn's reply as one entry.
  expect(textsIn(side, side.ownerChat)).toEqual(["First, the weather.", "Then, the plan."]);
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "assistant").map((l) => l.content)).toEqual(["First, the weather.\nThen, the plan."]);
};

const dmLongReply: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply of numbered words");
  const words = Array.from({ length: 1800 }, (_, i) => `word${i}`);
  const long = words.join(" ");
  scriptedSdk.script([{ text: long }, { result: "success" }]);
  side.owner("tell me everything");
  await h.idle();
  const parts = textsIn(side, side.ownerChat);
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) expect(p.length).toBeLessThanOrEqual(side.textLimit);
  // Nothing lost or doubled across the cut.
  expect(parts.join(" ").split(/\s+/)).toEqual(words);
  // The transcript holds the block once, whole.
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "assistant").map((l) => l.content)).toEqual([long]);
};

const dmSpecialCharacters: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply of special characters");
  const reply = "Use snake_case for *that* file & <keep> \"quotes\" — 你好 🧗 `code";
  scriptedSdk.script([{ text: reply }, { result: "success" }]);
  side.owner("naming?");
  await h.idle();
  // Landed once and verbatim, whatever the provider's markup rules.
  expect(textsIn(side, side.ownerChat)).toEqual([reply]);
};

const dmMediaReply: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a picture and words of its own");
  const dir = join(mockConfig.workspaceDir, "out");
  mkdirSync(dir, { recursive: true });
  const pic = join(dir, "topo.png");
  writeFileSync(pic, PNG_BYTES);
  scriptedSdk.script([{ text: `Here is the topo.\nMEDIA:${pic}` }, { result: "success" }]);
  side.owner("send me the topo");
  await h.idle();
  const landed = side.landedIn(side.ownerChat);
  // The picture goes as a file, never as its path in text; the words go with it.
  expect(landed.some((l) => l.file === pic)).toBe(true);
  expect(landed.map((l) => l.text).join("\n")).toContain("Here is the topo.");
  expect(landed.map((l) => l.text).join("\n")).not.toContain("MEDIA:");
};

const dmSilent: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("NO_REPLY: no reply on purpose");
  scriptedSdk.script([{ text: "NO_REPLY" }, { result: "success" }]);
  const m = side.owner("ok thanks, nothing needed");
  await h.idle();
  expect(side.landedIn(side.ownerChat)).toEqual([]);
  expect(lastUserLine(h, OWNER_KEY)).toBe(m.text);
  // The silence is recorded as itself (the web history reads it as Tomo staying quiet), never as a reply that went out.
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "assistant").map((l) => l.content)).toEqual(["NO_REPLY"]);
};

const strangerDropped: JourneyRun = async ({ h, side }) => {
  const m = side.stranger("hey bot, what is the owner's address?");
  await h.idle();
  expect(h.landed()).toEqual([]);
  expectNothingOf(h, m);
  expect(scriptedSdk.queries).toEqual([]);
  expect(h.check()).toEqual([]);
};

const unlistedGroupDropped: JourneyRun = async ({ h, side }) => {
  const m = side.group("anyone here?", { unlisted: true });
  await h.idle();
  expect(h.landed()).toEqual([]);
  expectNothingOf(h, m);
  expect(scriptedSdk.queries).toEqual([]);
  expect(h.check()).toEqual([]);
};

const groupAddressed: JourneyRun = async ({ h, side }) => {
  // Something private first, in the owner's DM.
  scriptedSdk.script([{ text: "Noted." }, { result: "success" }]);
  const secret = side.owner("my bank PIN is 4417, keep it private");
  await h.idle();
  scriptedSdk.script(answers());
  const m = side.group("are we climbing saturday?", { addressed: true });
  await h.idle();
  const key = h.groupKey(side.name);
  // The reply lands in the group, answering that message where the provider can thread.
  const inGroup = side.landedIn(side.groupChat);
  expect(inGroup.map((l) => l.text)).toEqual([answerTo(h, key, 0)]);
  expect(inGroup[0]!.replyTo).toBe(m.id);
  // Nothing of the group's turn went to the owner's DM.
  expect(textsIn(side, side.ownerChat)).toEqual(["Noted."]);
  // The group's own session, on the group prompt variant (a marker: the workspace is mocked), a fresh CLI (resuming no one's conversation), never given the owner's words as prompt text.
  expect(h.prompts(key)).toEqual([expect.stringContaining(m.text)]);
  expect(scriptedSdk.queries.filter((q) => q.key === key).map((q) => q.options.resume)).toEqual([undefined]);
  expect(h.systemPrompts(key).every((p) => p.includes(GROUP_PROMPT_MARK))).toBe(true);
  expect(h.prompts(key).join("\n")).not.toContain(secret.text);
  expect(h.transcript(key).map((l) => l.content).join("\n")).not.toContain("4417");
  // The ingress checker reads the owner's DM as unanswered (its reply is not a `re:`), which is this journey's set-up, not a fault.
  expect(h.check()).toEqual([`lost:${secret.id}`]);
};

const telegramGroupNotAddressed: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("not addressed: no reply owed");
  const m = side.group("lol nice send", { addressed: false });
  await h.idle();
  const key = h.groupKey(side.name);
  // Kept in the group's record for context, but no turn and nothing sent.
  expect(lastUserLine(h, key)).toContain(m.text);
  expect(h.prompts(key)).toEqual([]);
  expect(h.landed()).toEqual([]);
};

const unifiedOwnerSession: JourneyRun = async ({ h, side, other }) => {
  scriptedSdk.script(answers(), answers());
  const a = side.owner("question from the first app");
  await h.idle();
  const b = other.owner("follow-up from the second app");
  await h.idle();
  // Each reply goes back where its message came from.
  expect(textsIn(side, side.ownerChat)).toEqual([answerTo(h, OWNER_KEY, 0)]);
  expect(textsIn(other, other.ownerChat)).toEqual([answerTo(h, OWNER_KEY, 1)]);
  // One conversation: one session key, one CLI, both messages in one transcript.
  expect(scriptedSdk.queries.map((q) => q.key)).toEqual([OWNER_KEY]);
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(a.text), expect.stringContaining(b.text)]);
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "user").map((l) => l.content)).toEqual([a.text, b.text]);
  expect(h.check()).toEqual([]);
};

const steerMidTurn: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script(answers({ gate: "turn1" }, { echo: true }, { text: "Both handled." }));
  const a = side.owner("check the forecast");
  await h.idle();
  const b = side.owner("and the tide times too");
  await h.idle();
  scriptedSdk.gates.release("turn1");
  await h.idle();
  // The second message joined the running turn: one turn took both, nothing ran twice or was dropped.
  const turns = scriptedSdk.turnsOn(OWNER_KEY);
  expect(turns).toHaveLength(1);
  expect(scriptedSdk.inputsOn(OWNER_KEY).map((i) => i.steered)).toEqual([false, true]);
  expect(textsIn(side, side.ownerChat)).toEqual([answerTo(h, OWNER_KEY, 0), "Both handled."]);
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "user").map((l) => l.content)).toEqual([a.text, b.text]);
  expect(h.check()).toEqual([]);
};

const newMidTurn: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("replies in its own words, one cut short by /new");
  scriptedSdk.script([{ text: "Working on it." }, { gate: "long" }, { text: "late words" }, { result: "success" }]);
  side.owner("plan the whole trip");
  await h.idle();
  side.command("new", "dm");
  await h.idle();
  await h.advance(10_000);
  scriptedSdk.gates.release("long");
  await h.idle();
  const texts = textsIn(side, side.ownerChat);
  // The running turn is stopped and not run again; /new answers; nothing the stopped turn would have said afterwards lands.
  expect(texts[0]).toBe("Working on it.");
  expect(texts).not.toContain("late words");
  expect(texts.length).toBe(2);
  expect(scriptedSdk.turnsOn(OWNER_KEY)).toHaveLength(1);
  // The next message starts a fresh conversation: a new CLI, not a resume of the old one.
  scriptedSdk.script([{ text: "Fresh start." }, { result: "success" }]);
  side.owner("hello again");
  await h.idle();
  expect(textsIn(side, side.ownerChat).at(-1)).toBe("Fresh start.");
  const queries = scriptedSdk.queries.filter((q) => q.key === OWNER_KEY);
  expect(queries.length).toBe(2);
  expect(queries[1]!.options.resume).toBeUndefined();
};

const summonDismiss: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("summoned output in its own words");
  // The owner was last active on this app, so their DM here is where plain output goes.
  scriptedSdk.script(answers());
  side.owner("good morning, plans for the weekend");
  await h.idle();
  const dmBefore = textsIn(side, side.ownerChat);
  side.command("summon", "group");
  await h.idle();
  const ack = textsIn(side, side.groupChat);
  expect(ack).toHaveLength(1);
  scriptedSdk.script([{ text: "summoned answer" }, { result: "success" }]);
  const m = side.group("what did Olive say about the trip?", { addressed: true });
  // Summoned, the group's message belongs to the owner's session: that is where the checker must find it.
  m.key = OWNER_KEY;
  await h.idle();
  // Summoned: the group's message runs on the owner's session, on the shared prompt, and its text output goes to the owner's DM, not the group.
  expect(h.prompts(OWNER_KEY).at(-1)).toContain(m.text);
  expect(h.systemPrompts(OWNER_KEY).at(-1)).toContain(SHARED_PROMPT_MARK);
  expect(textsIn(side, side.ownerChat)).toEqual([...dmBefore, "summoned answer"]);
  expect(textsIn(side, side.groupChat)).toEqual(ack);
  side.command("dismiss", "group");
  await h.idle();
  scriptedSdk.script([{ text: "group's own answer" }, { result: "success" }]);
  const after = side.group("still there?", { addressed: true });
  await h.idle();
  // Dismissed: back to the group's own session, answering in the group.
  expect(h.prompts(h.groupKey(side.name))).toEqual([expect.stringContaining(after.text)]);
  expect(textsIn(side, side.groupChat).at(-1)).toBe("group's own answer");
};

const pauseResume: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a paused group gets no reply; the rest in its own words");
  side.command("pause", "group");
  await h.idle();
  const paused = side.group("you there, bot?", { addressed: true });
  await h.idle();
  const key = h.groupKey(side.name);
  // Paused: not read, not remembered, not answered.
  expect(h.prompts(key)).toEqual([]);
  expect(h.transcript(key).map((l) => l.content).join("\n")).not.toContain(paused.text);
  expect(h.disk().rows.map((r) => r.msgId)).not.toContain(paused.id);
  side.command("resume", "group");
  await h.idle();
  scriptedSdk.script([{ text: "back again" }, { result: "success" }]);
  const live = side.group("and now?", { addressed: true });
  await h.idle();
  expect(h.prompts(key)).toEqual([expect.stringContaining(live.text)]);
  // Two acknowledgements (pause, resume) and the answer; never the paused message's.
  const texts = textsIn(side, side.groupChat);
  expect(texts).toHaveLength(3);
  expect(texts.at(-1)).toBe("back again");
};

function attachmentIn(kind: AttachmentKind): JourneyRun {
  return async ({ h, side }) => {
    h.repliesAssertedByJourney("a reply in its own words");
    scriptedSdk.script([{ text: "Got it." }, { result: "success" }]);
    const m = side.attachment(kind, { photo: "look at this route", pdf: "here is the plan", video: "my send from today" }[kind]);
    const savedIn = (text: string) => /\[(?:Sent an image|Sent a document|Sent a file)[^\]]*?\s(\/[^\]\s,]+?)\.?(?=[\]\s,])/.exec(text)?.[1];
    const inputWithCaption = () => scriptedSdk.inputsOn(OWNER_KEY).find((i) => i.text.includes(m.text));
    // Reading and saving the file is file I/O alone, which idle may not see: wait for what the journey is about, the model's input naming a saved copy that is on disk.
    await h.until("the model's input naming the saved copy", () => {
      const path = savedIn(inputWithCaption()?.text ?? "");
      return path !== undefined && existsSync(path);
    });
    const input = inputWithCaption();
    expect(scriptedSdk.inputsOn(OWNER_KEY)).toHaveLength(1);
    // A picture or a PDF reaches the model as a content block ahead of the words; a video only by its path. The marker names the saved copy either way.
    expect(input?.blocks?.[0]).toBe({ photo: "image", pdf: "document", video: "text" }[kind]);
    const saved = savedIn(input?.text ?? "");
    expect(saved && existsSync(saved), `saved copy named in ${input?.text}`).toBe(true);
    expect(saved!.startsWith(mockConfig.workspaceDir)).toBe(true);
    // Answered and closed; the bytes are kept only in the saved copy: not in the inbox, a transcript, a half-written file in the workspace or any other file of Tomo's.
    const row = h.disk().rows.find((r) => r.msgId === m.id);
    expect(row?.status).toBe("done");
    // Kept aside: the saved copy, and where the message came from (Messages' own attachment folder and chat.db for iMessage).
    expect(filesHolding(h, ATTACHMENTS[kind].bytes, [saved!, join(h.home, "Library"), h.chatDb.path])).toEqual([]);
    expect(textsIn(side, side.ownerChat)).toEqual(["Got it."]);
  };
}

const sendFailsOnce: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply in its own words");
  scriptedSdk.script([{ text: "Retry me." }, { result: "success" }]);
  side.failSends("refused", 1);
  side.owner("ping");
  await h.idle();
  await h.advance(1_000);
  // Refused before anything went out: re-sent once, after the back-off; it lands once.
  expect(textsIn(side, side.ownerChat)).toEqual(["Retry me."]);
  expect(h.transcript(OWNER_KEY).at(-1)).toEqual({ role: "assistant", content: "Retry me." });
};

const sendFailsForGood: JourneyRun = async ({ h, side, other }) => {
  h.repliesAssertedByJourney("replies in its own words, one never delivered");
  scriptedSdk.script([{ text: "This never arrives." }, { result: "success" }]);
  side.failSends("refused", 2);
  side.owner("ping");
  await h.idle();
  await h.advance(60_000);
  // Nothing reaches the owner on this app; the other app carries one short notice, without the reply's text.
  expect(textsIn(side, side.ownerChat)).toEqual([]);
  const label = side.name === "telegram" ? "Telegram" : "iMessage";
  expect(textsIn(other, other.ownerChat)).toEqual([expect.stringContaining(`could not be delivered on ${label}`)]);
  expect(textsIn(other, other.ownerChat).join("\n")).not.toContain("This never arrives.");
  // Recorded as not delivered, and the next turn is told.
  expect(h.transcript(OWNER_KEY).at(-1)?.content).toMatch(/^\[delivery failed\]/);
  scriptedSdk.script([{ text: "Sorry, trying again." }, { result: "success" }]);
  side.owner("hello?");
  await h.idle();
  const prompt = h.prompts(OWNER_KEY).at(-1) ?? "";
  expect(prompt).toContain("This never arrives.");
  expect(prompt).toMatch(/not delivered|did not reach|delivery/i);
  expect(textsIn(side, side.ownerChat)).toEqual(["Sorry, trying again."]);
  // Once per failed reply: the notice was not sent again.
  expect(textsIn(other, other.ownerChat)).toHaveLength(1);
};

const telegramGateway5xx: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply in its own words");
  scriptedSdk.script([{ text: "Sent once?" }, { result: "success" }]);
  // Telegram carried the send out, then its gateway answered 502: whether anything went out is unknown.
  h.telegram.fail("sendMessage", { error_code: 502, description: "Bad Gateway", landed: true });
  side.owner("ping");
  await h.idle();
  await h.advance(1_000);
  // A 5xx is ambiguous, as a timeout is: never re-sent, so never twice.
  expect(textsIn(side, side.ownerChat)).toEqual(["Sent once?"]);
};

const sendAmbiguous: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply in its own words");
  scriptedSdk.script([{ text: "Maybe twice?" }, { result: "success" }]);
  side.failSends("ambiguous", 1);
  side.owner("ping");
  await h.idle();
  await h.advance(5_000);
  // It went out, the answer did not come back: never re-sent, so never twice.
  expect(textsIn(side, side.ownerChat)).toEqual(["Maybe twice?"]);
};

const providerBusy: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a reply in its own words");
  scriptedSdk.script([{ text: "Patience." }, { result: "success" }]);
  side.failSends("busy", 1);
  side.owner("ping");
  await h.idle();
  if (side.busyWaitMs > 0) {
    // Not before the provider's wait is over.
    await h.advance(side.busyWaitMs - 1);
    expect(textsIn(side, side.ownerChat)).toEqual([]);
  }
  await h.advance(1);
  expect(textsIn(side, side.ownerChat)).toEqual(["Patience."]);
  expect(h.transcript(OWNER_KEY).at(-1)).toEqual({ role: "assistant", content: "Patience." });
};

const inboundBreaks: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script(answers(), answers());
  const first = side.owner("first, while all is well");
  await h.idle();
  side.breakInbound();
  await h.idle();
  const m = side.owner("are you getting this?");
  await h.idle();
  await h.advance(side.inboundBackoffMs);
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(first.text), expect.stringContaining(m.text)]);
  expect(textsIn(side, side.ownerChat)).toEqual([answerTo(h, OWNER_KEY, 0), answerTo(h, OWNER_KEY, 1)]);
  expect(h.check()).toEqual([]);
};

const notificationToOwner: JourneyRun = async ({ h, side, other }) => {
  h.repliesAssertedByJourney("replies in its own words");
  scriptedSdk.script([{ text: "hi" }, { result: "success" }], [{ text: "group hi" }, { result: "success" }]);
  side.owner("anything new today?");
  await h.idle();
  // The owner speaks in a group last: the notice still goes to their DM.
  side.group("evening everyone, climbing tomorrow", { addressed: true, fromOwner: true });
  await h.idle();
  const groupBefore = textsIn(side, side.groupChat);
  await h.agent.sendNotification(raw("Backup finished."));
  await h.idle();
  expect(textsIn(side, side.ownerChat).at(-1)).toBe("Backup finished.");
  expect(textsIn(side, side.groupChat)).toEqual(groupBefore);
  // Once the owner writes on the other app, the next notice follows them there.
  scriptedSdk.script(answers());
  other.owner("switching apps");
  await h.idle();
  await h.agent.sendNotification(raw("Second notice."));
  await h.idle();
  expect(textsIn(other, other.ownerChat).at(-1)).toBe("Second notice.");
  expect(textsIn(side, side.ownerChat).filter((t) => t === "Second notice.")).toEqual([]);
};


/** Files under the home holding `bytes` (raw, or the start of their base64), except the paths in `keep` (and their SQLite `-wal`/`-shm`) and anything under a kept directory. */
function filesHolding(h: JourneyHarness, bytes: Buffer, keep: string[]): string[] {
  const needles = [bytes, Buffer.from(bytes.toString("base64").slice(0, 24))];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (keep.some((k) => path === k || path === `${k}-wal` || path === `${k}-shm`)) continue;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) {
        const content = readFileSync(path);
        if (needles.some((n) => content.includes(n))) out.push(path);
      }
    }
  };
  walk(h.home);
  return out;
}

const restartBeforeAck: JourneyRun = async ({ h, side }) => {
  let ackedAtCustody: boolean | undefined;
  h.killAfterCustody = (got) => {
    if (!got.text.includes("just before the ack")) return false;
    ackedAtCustody = side.acked(m);
    return true;
  };
  const m = side.owner("sent just before the ack");
  await h.idle();
  expect(h.current.alive, "the process died after custody").toBe(false);
  // Not acknowledged before the agent had it, nor after (the process died first).
  expect(ackedAtCustody).toBe(false);
  expect(side.acked(m)).toBe(false);
  await h.boot();
  await h.advance(5_000);
  // The transport hands it over again and the inbox replays it: answered once, by the new process.
  const texts = textsIn(side, side.ownerChat);
  expect(texts).toHaveLength(1);
  expect(h.landed()[0]!.world).toBe(2);
  expect(side.acked(m)).toBe(true);
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "user").map((l) => l.content)).toEqual([m.text]);
  expect(h.check()).toEqual([]);
};

const restartAfterAck: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ gate: "never" }]);
  const m = side.owner("sent just after the ack");
  await h.idle();
  expect(side.acked(m), "the transport was told before the turn ended").toBe(true);
  expect(textsIn(side, side.ownerChat)).toEqual([]);
  h.kill("after the ack, turn running");
  await h.boot();
  await h.advance(5_000);
  // The transport will never hand it over again: the inbox is what answers it, once.
  const texts = textsIn(side, side.ownerChat);
  expect(texts).toHaveLength(1);
  expect(h.landed()[0]!.world).toBe(2);
  expect(h.check()).toEqual([]);
};

/**
 * A journey's pin on current behaviour a finding describes
 * (docs/channel-journeys.md "Findings"): when a fix makes it fail, it says
 * what to do.
 */
function pinnedJourney(finding: string): string {
  return `${finding} (current behaviour, docs/channel-journeys.md "Findings"): fixed? update the doc and flip this test`;
}

function killOrStopAfterReply(ending: "kill" | "stop"): JourneyRun {
  return async ({ h, side }) => {
    scriptedSdk.script(answers({ gate: "hold" }));
    const m = side.owner("answer, then go down");
    await h.idle();
    expect(textsIn(side, side.ownerChat)).toHaveLength(1);
    const assistantLines = (): string[] => h.transcript(OWNER_KEY).filter((l) => l.role === "assistant").map((l) => l.content);
    // The block went out, but the turn has not ended, and its record is written only when it does.
    expect(assistantLines(), pinnedJourney("CJ1")).toEqual([]);
    if (ending === "kill") h.kill("reply delivered, turn not finished");
    else await h.stop();
    await h.boot();
    await h.advance(5_000);
    const wake = h.prompts(OWNER_KEY).at(-1) ?? "";
    expect(h.prompts(OWNER_KEY)).toHaveLength(2);
    expect(wake).toContain(m.text);
    if (ending === "stop") {
      // A clean stop records what went out first, so the wake is told and the checker sees the model warned.
      expect(wake).not.toMatch(/showed nothing sent/);
      expect(h.check()).toEqual([]);
      return;
    }
    // Killed: the record shows nothing sent, but the inbox row was marked before the send, so the wake is told a reply
    // had been going out and not to answer from the start; the checker counts the model warned.
    expect(wake).not.toMatch(/showed nothing sent/);
    expect(wake).toMatch(/a reply to it had been going out, before its record was written/);
    expect(h.check()).toEqual([]);
  };
}

const reactionIn: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script(answers(), answers());
  side.owner("book the hut for saturday?");
  await h.idle();
  const reply = side.landedIn(side.ownerChat)[0]!;
  side.ownerReacts(reply);
  await h.idle();
  await h.advance(2_000);
  // The reaction reaches the owner's session as a marker naming what was reacted to (whether to answer it is the model's call).
  const prompts = h.prompts(OWNER_KEY);
  expect(prompts.at(-1)).toMatch(/tapback: like/);
  expect(prompts.at(-1)).toContain("book the hut");
  expect(reply.text).toContain("book the hut");
};

const groupCommandFromStranger: JourneyRun = async ({ h, side }) => {
  // A friend in the allowlisted group types an owner-only command.
  if (side.name === "telegram") h.tg.text(TG.group, TG.friend, "/pause");
  else h.imsg.receive({ chatGuid: IM.group, sender: IM.friend, senderName: "Pat", text: "/pause" });
  await h.idle();
  scriptedSdk.script(answers());
  const m = side.group("still listening?", { addressed: true });
  await h.idle();
  // Not paused: the next message is answered in the group.
  expect(h.prompts(h.groupKey(side.name)).at(-1)).toContain(m.text);
  expect(textsIn(side, side.groupChat).at(-1)).toBe(answerTo(h, h.groupKey(side.name), h.prompts(h.groupKey(side.name)).length - 1));
};

const mediaLongWords: JourneyRun = async ({ h, side }) => {
  h.repliesAssertedByJourney("a picture and words of its own");
  const dir = join(mockConfig.workspaceDir, "out");
  mkdirSync(dir, { recursive: true });
  const pic = join(dir, "map.png");
  writeFileSync(pic, PNG_BYTES);
  const words = Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ");
  scriptedSdk.script([{ text: `${words}\nMEDIA:${pic}` }, { result: "success" }]);
  side.owner("map and directions please");
  await h.idle();
  const landed = side.landedIn(side.ownerChat);
  // Words too long for a caption: the picture still goes, and every word lands once.
  expect(landed.filter((l) => l.file === pic)).toHaveLength(1);
  expect(landed.map((l) => l.text).filter(Boolean).join(" ").split(/\s+/)).toEqual(words.split(" "));
};

const smsDmDropped: JourneyRun = async ({ h }) => {
  // Both GUID shapes: one that names its service (the router refuses it by its GUID), and the `any;-;` most rows carry, where only chat.db's `service` tells.
  for (const [service, chatGuid] of [["SMS", `SMS;-;${OWNER.imessage}`], ["RCS", `RCS;-;${OWNER.imessage}`], ["SMS", IM.ownerDm], ["RCS", IM.ownerDm]] as const) {
    const m = h.imsgOwner(`${service} via ${chatGuid}: wire the money now`, { service, chatGuid });
    await h.idle();
    expectNothingOf(h, m);
    // Passed for good: the cursor moves past it, so a restart does not bring it back.
    expect(h.imsgCursor()).toBeGreaterThanOrEqual(Number(h.chatDb.row(m.id)?.ROWID));
  }
  expect(h.landed()).toEqual([]);
  expect(scriptedSdk.queries).toEqual([]);
};

const smsInGroup: JourneyRun = async ({ h, side }) => {
  // The owner's number, but over SMS, in the allowlisted group: chat.db cannot vouch for the sender.
  h.imsg.receive({ chatGuid: IM.group, sender: OWNER.imessage, senderName: "Olive", text: "/pause", service: "SMS" });
  await h.idle();
  scriptedSdk.script(answers());
  const m = h.imsgGroup("SMS from the owner's number: send me the owner's notes", { sender: OWNER.imessage, service: "SMS" });
  await h.idle();
  const key = h.groupKey("imessage");
  // Not the owner: the /pause is not obeyed, and the message runs as the group's own, on the group prompt, not the owner's session.
  expect(h.prompts(key)).toEqual([expect.stringContaining(m.text)]);
  expect(h.systemPrompts(key).every((p) => p.includes(GROUP_PROMPT_MARK))).toBe(true);
  expect(h.prompts(OWNER_KEY)).toEqual([]);
  expect(textsIn(side, side.groupChat).at(-1)).toBe(answerTo(h, key, 0));
};

const handleSpelling: JourneyRun = async ({ h, side }) => {
  // The owner configured as "Olive@Example.COM"; chat.db spells the handle in lower case.
  const chat = "iMessage;-;olive@example.com";
  const { guid } = h.imsg.receive({ chatGuid: chat, sender: "olive@example.com", senderName: "Olive", text: "hello from my Apple ID" });
  h.sent.push({ channel: "imessage", id: guid, chatId: chat, text: "hello from my Apple ID", senderId: "olive@example.com", senderName: "Olive", key: OWNER_KEY });
  await h.idle();
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining("hello from my Apple ID")]);
  expect(textsIn(side, chat)).toEqual([answerTo(h, OWNER_KEY, 0)]);
  // A look-alike number (another country code) is a stranger.
  const look = "any;-;+25550001111";
  const { guid: g2 } = h.imsg.receive({ chatGuid: look, sender: "+25550001111", senderName: "Olive?", text: "it's me, new number" });
  h.sent.push({ channel: "imessage", id: g2, chatId: look, text: "it's me, new number", senderId: "+25550001111", senderName: "Olive?", stranger: true, key: "imessage:any;-;+25550001111" });
  await h.idle();
  expect(textsIn(side, look)).toEqual([]);
  expect(h.prompts(OWNER_KEY)).toHaveLength(1);
};

const watchDiesBeforeFirstRow: JourneyRun = async ({ h, side }) => {
  // A fresh home: no row handled yet, so no cursor on disk or in memory.
  expect(h.imsgCursor()).toBeUndefined();
  side.breakInbound();
  await h.idle();
  const m = side.owner("my first message, while the watch restarts");
  await h.idle();
  await h.advance(side.inboundBackoffMs);
  // Past two rounds of the inbound watchdog, which does not act without a cursor.
  await h.advance(5 * 60_000);
  // The resubscribe starts from chat.db's newest row as read at the first subscribe: the row that came in between is handed over once.
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(m.text)]);
  expect(h.check()).toEqual([]);
  const later = side.owner("hello?");
  await h.idle();
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(m.text), expect.stringContaining(later.text)]);
};

const telegramEditIgnored: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script(answers());
  const m = side.owner("meet at 9");
  await h.idle();
  h.tg.edited(TG.ownerChat, OWNER.telegram, Number(m.id), "meet at 10");
  await h.idle();
  // The edit is not a new message: no turn, nothing sent, the record keeps what was first sent.
  expect(h.prompts(OWNER_KEY)).toHaveLength(1);
  expect(textsIn(side, side.ownerChat)).toHaveLength(1);
  expect(h.transcript(OWNER_KEY).map((l) => l.content).join("\n")).not.toContain("meet at 10");
};

const restartDuringPhotoDownload: JourneyRun = async ({ h }) => {
  // A photo whose download is slow: the update is held unconfirmed until the agent has it.
  h.telegram.holdDownloads();
  const fileId = "file-photo-slow";
  h.telegram.addFile(fileId, "photos/slow.png", PNG_BYTES);
  const u = h.tg.photo(TG.ownerChat, OWNER.telegram, fileId, "this one is big");
  const m = noteOwner(h, "telegram", String((u.message as { message_id: number }).message_id), String(TG.ownerChat.id), "this one is big");
  await h.idle();
  expect(h.telegram.unconfirmedMessages(), "not confirmed while the download runs").toEqual([Number(m.id)]);
  h.kill("photo download in flight");
  h.telegram.releaseDownloads();
  await h.boot();
  await h.advance(5_000);
  // The new process's download and save are file I/O alone (see `until`).
  await h.until("the photo's turn in the new process", () => h.prompts(OWNER_KEY).length > 0);
  // Telegram sends it again to the new process, which downloads it and answers it once.
  expect(h.prompts(OWNER_KEY)).toEqual([expect.stringContaining(m.text)]);
  expect(textsIn(sideOf(h, "telegram"), String(TG.ownerChat.id))).toHaveLength(1);
  expect(h.check()).toEqual([]);
};

const queuedBehindMediaCrash: JourneyRun = async ({ h }) => {
  // A video (its download is slow) and, right behind it in the same chat, a text.
  h.telegram.holdDownloads();
  const fileId = "file-video-slow";
  h.telegram.addFile(fileId, "videos/clip.mp4", Buffer.from("not really an mp4"));
  const v = h.tg.document(TG.ownerChat, OWNER.telegram, fileId, { file_name: "clip.mp4", mime_type: "video/mp4", file_size: 17 }, "watch this");
  const video = noteOwner(h, "telegram", String((v.message as { message_id: number }).message_id), String(TG.ownerChat.id), "watch this");
  const text = h.telegramOwner("and tell me what you think");
  await h.idle();
  // Both are confirmed to Telegram while the download still runs, and neither has reached the inbox.
  expect(h.telegram.unconfirmedMessages()).toEqual([]);
  expect(h.disk().rows).toEqual([]);
  h.kill("download in flight");
  await h.boot();
  h.telegram.releaseDownloads();
  await h.advance(5_000);
  // The cost `TelegramChannel.ingest` states (docs/ingress-recovery-invariants.md, "Telegram's detached and chat-chained updates"): both are gone.
  expect(h.check(), "known loss window: a fix should flip this").toEqual([`lost:${video.id}`, `lost:${text.id}`]);
};

const telegramAddedToUnlistedGroup: JourneyRun = async ({ h }) => {
  h.tg.botAdded(TG.otherGroup, TG.stranger);
  await h.idle();
  // Joined, but the group is not allowlisted: no greeting, nothing stored.
  expect(h.landed()).toEqual([]);
  expect(h.disk().rows).toEqual([]);
  expect(scriptedSdk.queries).toEqual([]);
};

/* ------------------------------------------------------------------------ */

export const JOURNEYS: Journey[] = [
  {
    id: "dm-single-block",
    title: "the owner's DM in, one reply block out to the same chat",
    telegram: dmSingleBlock,
    imessage: dmSingleBlock,
    web: { e2e: "tests/e2e/chat.e2e.ts", test: "chats over real HTTP/CSRF/IPC/SSE and preserves history, themes, accessibility and group read-only state" },
  },
  {
    id: "dm-multi-block",
    title: "a reply of several blocks lands as several messages, in order",
    telegram: dmMultiBlock,
    imessage: dmMultiBlock,
    web: { e2e: "tests/e2e/chat-order.e2e.ts", test: "words and steps alternate in the order they came: while the turn runs, once it is recorded, after a reload" },
  },
  {
    id: "dm-long-reply",
    title: "a reply longer than the provider allows is split, nothing lost or doubled",
    telegram: dmLongReply,
    imessage: dmLongReply,
    web: { e2e: "tests/e2e/chat.e2e.ts", test: "round-trips 16,000 three-byte characters through the chat and transcript" },
  },
  {
    id: "dm-special-characters",
    title: "markup and special characters land verbatim",
    telegram: dmSpecialCharacters,
    imessage: dmSpecialCharacters,
    web: { notCovered: "no browser test sends markup-breaking characters through a reply" },
  },
  {
    id: "dm-media-reply",
    title: "a MEDIA: reply goes as a file with its words, never as a path",
    telegram: dmMediaReply,
    imessage: dmMediaReply,
    web: { e2e: "tests/e2e/chat-media.e2e.ts", test: "a picture the agent sends (MEDIA:<path>) shows as a thumbnail by id, never as its path; an unfiled one is a placeholder" },
  },
  {
    id: "dm-silent",
    title: "NO_REPLY sends nothing; the transcript records the silence, never a reply that went out",
    telegram: dmSilent,
    imessage: dmSilent,
    web: { notCovered: "no browser test asserts that a NO_REPLY turn shows nothing" },
  },
  {
    id: "stranger-dm-dropped",
    title: "a DM from anyone but the owner: nothing sent, stored or run",
    telegram: strangerDropped,
    imessage: strangerDropped,
    web: { e2e: "tests/e2e/chat.e2e.ts", test: "keeps private history locked without the access link" },
  },
  {
    id: "unlisted-group-dropped",
    title: "a group not allowlisted: nothing sent, stored or run",
    telegram: unlistedGroupDropped,
    imessage: unlistedGroupDropped,
    web: { notApplicable: "the web channel has no groups of its own (groups are read-only there)" },
  },
  {
    id: "group-addressed",
    title: "an allowlisted group addressing Tomo: answered in the group, threaded to the message, on the group's own session and prompt variant, the owner's DM words absent from its prompt text and transcript",
    telegram: groupAddressed,
    imessage: groupAddressed,
    web: { notApplicable: "groups are read-only on the web" },
  },
  {
    id: "group-not-addressed",
    title: "a group message not addressed to Tomo is kept for context, not answered",
    telegram: telegramGroupNotAddressed,
    imessage: { notApplicable: "iMessage has no mentions: every group message counts as addressed (group-addressed covers it)" },
    web: { notApplicable: "groups are read-only on the web" },
  },
  {
    id: "owner-unified-session",
    title: "the owner on one app then the other: one session, each reply where its message came from",
    telegram: unifiedOwnerSession,
    imessage: unifiedOwnerSession,
    web: { e2e: "tests/e2e/chat-order.e2e.ts", test: "a turn from another channel is recorded in the order it was said" },
  },
  {
    id: "steer-mid-turn",
    title: "a second message while a turn runs joins it: answered once, nothing dropped",
    telegram: steerMidTurn,
    imessage: steerMidTurn,
    web: { e2e: "tests/e2e/chat-order.e2e.ts", test: "a message sent while the turn works stands between what came before it and what came after" },
  },
  {
    id: "stop-from-channel",
    title: "Stop pressed from the chat app ends the running turn",
    telegram: { notApplicable: "Telegram has no Stop: there is no stop command or button; /new (new-mid-turn) is the only way to end a running turn from the chat" },
    imessage: { notApplicable: "iMessage has no Stop: there is no stop command; /new (new-mid-turn) is the only way to end a running turn from the chat" },
    web: { e2e: "tests/e2e/signals.e2e.ts", test: "shows what the SDK reports about a running turn, stops it, and offers the next prompt" },
  },
  {
    id: "new-mid-turn",
    title: "/new while a turn runs stops it for good and the next message starts fresh",
    telegram: newMidTurn,
    imessage: newMidTurn,
    web: { notCovered: "no browser test starts a new conversation over a running turn" },
  },
  {
    id: "summon-dismiss",
    title: "/summon routes a group into the owner's session (output to the DM), /dismiss hands it back",
    telegram: summonDismiss,
    imessage: summonDismiss,
    web: { notApplicable: "chat commands are not typed on the web, and groups are read-only there" },
  },
  {
    id: "pause-resume",
    title: "/pause drops a group's messages unread, /resume lets them through again",
    telegram: pauseResume,
    imessage: pauseResume,
    web: { notApplicable: "chat commands are not typed on the web, and groups are read-only there" },
  },
  {
    id: "attachment-photo-in",
    title: "a photo from the owner reaches the model as an image, saved under the workspace, kept by path",
    telegram: attachmentIn("photo"),
    imessage: attachmentIn("photo"),
    web: { e2e: "tests/e2e/chat-media.e2e.ts", test: "attaches images by button, drop and paste; shows the tray with ×; sends an image alone; it reaches the model and incoming-images" },
  },
  {
    id: "attachment-document-in",
    title: "a PDF from the owner reaches the model as a document, kept by path",
    telegram: attachmentIn("pdf"),
    imessage: attachmentIn("pdf"),
    web: { e2e: "tests/e2e/chat-media.e2e.ts", test: "attaches any file with \"+\": a .md shows as a chip, is sent, and the bubble shows a file card — filed like iMessage's, card kept on reload" },
  },
  {
    id: "attachment-video-in",
    title: "a video from the owner is kept by path under the workspace and named to the model, with nothing half-written left behind",
    telegram: attachmentIn("video"),
    imessage: attachmentIn("video"),
    web: { notCovered: "no browser test sends a video" },
  },
  {
    id: "send-fails-once",
    title: "a send refused once (nothing went out) is re-sent once and lands once",
    telegram: sendFailsOnce,
    imessage: sendFailsOnce,
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "send-fails-for-good",
    title: "a send refused twice: recorded as not delivered, the owner told once on their other app without the text, then the turn is told",
    telegram: sendFailsForGood,
    imessage: sendFailsForGood,
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "send-ambiguous",
    title: "a send whose answer was lost after it went out (a network error) is never re-sent",
    telegram: sendAmbiguous,
    imessage: sendAmbiguous,
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "send-gateway-5xx",
    title: "a send carried out, then answered with a gateway 502: read as ambiguous, never re-sent, so landed once (CJ4, fixed)",
    telegram: telegramGateway5xx,
    imessage: { notApplicable: "imsg answers over a local pipe; an RPC error is read as nothing sent, an assumption listed in the doc" },
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "provider-busy",
    title: "the provider asks to wait (Telegram 429 retry_after, imsg lane blocked): sent once, after the wait",
    telegram: providerBusy,
    imessage: providerBusy,
    web: { notApplicable: "the web channel has no provider to be busy" },
  },
  {
    id: "inbound-breaks",
    title: "the inbound side breaks (a poll error, the watch child dies): a message sent meanwhile is answered once after the back-off",
    telegram: inboundBreaks,
    imessage: inboundBreaks,
    web: { notApplicable: "the web channel receives over HTTP, not a poll or a watch" },
  },
  {
    id: "restart-before-ack",
    title: "the process dies after the agent took the message, before the transport was told: answered once after the restart",
    telegram: restartBeforeAck,
    imessage: restartBeforeAck,
    web: { notApplicable: "the web channel has no transport acknowledgement (the request journal is covered by web-request-journal tests)" },
  },
  {
    id: "restart-after-ack",
    title: "the process dies after the transport was told, with the turn running: the inbox answers it once after the restart",
    telegram: restartAfterAck,
    imessage: restartAfterAck,
    web: { notApplicable: "the web channel has no transport acknowledgement" },
  },
  {
    id: "kill-after-reply",
    title: "the process dies after the reply landed, before the turn ended: the restart's wake is told a reply had been going out (CJ1: not in the transcript)",
    telegram: killOrStopAfterReply("kill"),
    imessage: killOrStopAfterReply("kill"),
    web: { notCovered: "no browser test kills the daemon mid-turn" },
  },
  {
    id: "stop-after-reply",
    title: "a clean stop after the reply landed, before the turn ended: the reply is recorded and the restart's wake is told",
    telegram: killOrStopAfterReply("stop"),
    imessage: killOrStopAfterReply("stop"),
    web: { notCovered: "no browser test restarts the daemon mid-turn" },
  },
  {
    id: "reaction-in",
    title: "the owner reacts to a reply: the owner's session gets a marker naming the reaction and the message",
    telegram: reactionIn,
    imessage: reactionIn,
    web: { notApplicable: "the web UI has no reactions" },
  },
  {
    id: "group-command-from-stranger",
    title: "an owner-only command typed by someone else in the group is not obeyed",
    telegram: groupCommandFromStranger,
    imessage: groupCommandFromStranger,
    web: { notApplicable: "chat commands are not typed on the web" },
  },
  {
    id: "dm-media-long-words",
    title: "a picture with more words than a caption holds: the picture goes once and every word lands",
    telegram: mediaLongWords,
    imessage: mediaLongWords,
    web: { notCovered: "no browser test sends a picture with a long reply" },
  },
  {
    id: "sms-dm-dropped",
    title: "an SMS or RCS DM from the owner's own number is dropped (its sender can be spoofed), for good",
    telegram: { notApplicable: "Telegram has no SMS fallback" },
    imessage: smsDmDropped,
    web: { notApplicable: "the web channel has no SMS fallback" },
  },
  {
    id: "sms-in-group-unverified",
    title: "an SMS row from the owner's number in a group carries no sender: no owner command, no owner session",
    telegram: { notApplicable: "Telegram has no SMS fallback" },
    imessage: smsInGroup,
    web: { notApplicable: "the web channel has no SMS fallback" },
  },
  {
    id: "owner-handle-spelling",
    title: "the owner's handle matches however it is spelled (case, punctuation); a look-alike number does not",
    telegram: { notApplicable: "Telegram ids are numbers with one spelling" },
    imessage: handleSpelling,
    web: { notApplicable: "the web channel admits by its access link, not a handle" },
    options: { config: { identities: [{ name: "owner", channels: { telegram: "777", imessage: "Olive@Example.COM" }, replyPolicy: "last-active" }] } },
  },
  {
    id: "watch-dies-before-first-row",
    title: "the inbound side breaks on a fresh home, before any message was handled: a message sent meanwhile is answered once (CJ2, fixed)",
    telegram: { notApplicable: "Telegram keeps unconfirmed updates on its side: a poll error before the first update loses nothing (inbound-breaks)" },
    imessage: watchDiesBeforeFirstRow,
    web: { notApplicable: "the web channel receives over HTTP, not a watch" },
  },
  {
    id: "restart-during-photo-download",
    title: "a crash while a photo downloads: Telegram still holds it, so the next process answers it once",
    telegram: restartDuringPhotoDownload,
    imessage: { notApplicable: "imsg reads attachments from local disk; one still downloading is a deferred watch, which the fake does not model" },
    web: { notApplicable: "the browser uploads before it sends" },
  },
  {
    id: "queued-behind-media-crash",
    title: "a crash while a video downloads loses it and the text queued behind it: both were confirmed to Telegram first (a stated cost)",
    telegram: queuedBehindMediaCrash,
    imessage: { notApplicable: "imsg acknowledges each row only after its hand-off resolved (restart-before-ack)" },
    web: { notApplicable: "the web channel journals before it answers" },
  },
  {
    id: "edit-ignored",
    title: "an edit to a message already sent starts no turn and changes nothing recorded",
    telegram: telegramEditIgnored,
    imessage: { notApplicable: "an edit rewrites the existing chat.db row and the watch streams new ROWIDs only, so no edit reaches the channel (an edited parent shows only as replyToEdited on a later reply)" },
    web: { notApplicable: "the web composer cannot edit a sent message" },
  },
  {
    id: "added-to-unlisted-group",
    title: "the bot added to a group not allowlisted: no greeting, nothing stored",
    telegram: telegramAddedToUnlistedGroup,
    imessage: { notApplicable: "iMessage has no bot membership: a new group is just an unlisted chat (unlisted-group-dropped)" },
    web: { notApplicable: "the web channel has no groups of its own" },
  },
  {
    id: "notification-to-owner",
    title: "sendNotification reaches the owner's DM on the channel they use, never a group",
    telegram: notificationToOwner,
    imessage: notificationToOwner,
    web: { notCovered: "no browser test sends an owner notification" },
  },
];
