import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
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
  /** The owner sends a picture (a PNG) or a PDF in their DM. */
  attachment(kind: "photo" | "pdf", caption: string): Msg;
  /** The transport refuses the next `times` text sends: "refused" proves nothing went out, "ambiguous" may have, "busy" asks to wait. */
  failSends(fault: "refused" | "ambiguous" | "busy", times?: number): void;
  /** The inbound side breaks once (Telegram: a getUpdates network error; iMessage: the watch child dies), and heals after its back-off. */
  breakInbound(): void;
  /** The back-off after `breakInbound`. */
  inboundBackoffMs: number;
  landedIn(chatId: string): Landed[];
}

export interface JourneyCtx {
  h: JourneyHarness;
  side: ChannelSide;
  /** The other chat app, for journeys that cross them. */
  other: ChannelSide;
}

export type JourneyRun = (ctx: JourneyCtx) => Promise<void>;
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
        if (kind === "photo") {
          h.telegram.addFile(fileId, `photos/${fileId}.png`, PNG_BYTES);
          const u = h.tg.photo(TG.ownerChat, OWNER.telegram, fileId, caption);
          return noteOwner(h, "telegram", String((u.message as { message_id: number }).message_id), String(TG.ownerChat.id), caption);
        }
        const pdf = Buffer.from("%PDF-1.4\n% journey\n");
        h.telegram.addFile(fileId, `documents/${fileId}.pdf`, pdf);
        const u = h.tg.document(TG.ownerChat, OWNER.telegram, fileId, { file_name: "plan.pdf", mime_type: "application/pdf", file_size: pdf.length }, caption);
        return noteOwner(h, "telegram", String((u.message as { message_id: number }).message_id), String(TG.ownerChat.id), caption);
      },
      failSends: (fault, times = 1) => {
        if (fault === "refused") h.telegram.fail("sendMessage", { error_code: 502, description: "Bad Gateway" }, times);
        else if (fault === "busy") h.telegram.fail("sendMessage", { error_code: 429, description: "Too Many Requests: retry after 3", retry_after: 3 }, times);
        else h.telegram.fail("sendMessage", { network: "lostResponse" }, times);
      },
      breakInbound: () => { h.telegram.fail("getUpdates", { network: "before" }); },
      inboundBackoffMs: 3_000,
      landedIn: (chatId) => h.landed().filter((l) => l.channel === "telegram" && l.chatId === chatId),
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
      const dir = join(h.home, "Library", "Messages", "Attachments");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, kind === "photo" ? `IMG_${readdirSync(dir).length}.png` : `plan-${readdirSync(dir).length}.pdf`);
      const bytes = kind === "photo" ? PNG_BYTES : Buffer.from("%PDF-1.4\n% journey\n");
      writeFileSync(path, bytes);
      const m = h.imsgOwner(caption, { attachments: [{ path, mimeType: kind === "photo" ? "image/png" : "application/pdf", transferName: kind === "photo" ? "IMG.png" : "plan.pdf", totalBytes: bytes.length }] });
      return m;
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
    landedIn: (chatId) => h.landed().filter((l) => l.channel === "imessage" && l.chatId === chatId),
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
  scriptedSdk.script([{ text: "First, the weather." }, { tool: "Bash", input: { command: "true" } }, { toolResult: "ok" }, { text: "Then, the plan." }, { result: "success" }]);
  side.owner("weather and plan?");
  await h.idle();
  // Each block ships as it closes, in model order, as its own message; the transcript keeps the turn's reply as one entry.
  expect(textsIn(side, side.ownerChat)).toEqual(["First, the weather.", "Then, the plan."]);
  expect(h.transcript(OWNER_KEY).filter((l) => l.role === "assistant").map((l) => l.content)).toEqual(["First, the weather.\nThen, the plan."]);
};

const dmLongReply: JourneyRun = async ({ h, side }) => {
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
  const reply = "Use snake_case for *that* file & <keep> \"quotes\" — 你好 🧗 `code";
  scriptedSdk.script([{ text: reply }, { result: "success" }]);
  side.owner("naming?");
  await h.idle();
  // Landed once and verbatim, whatever the provider's markup rules.
  expect(textsIn(side, side.ownerChat)).toEqual([reply]);
};

const dmMediaReply: JourneyRun = async ({ h, side }) => {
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
  // The group's own session, on the group prompt, never told the owner's words.
  expect(h.prompts(key)).toEqual([expect.stringContaining(m.text)]);
  expect(h.systemPrompts(key).every((p) => p.includes(GROUP_PROMPT_MARK))).toBe(true);
  expect(h.prompts(key).join("\n")).not.toContain(secret.text);
  expect(h.transcript(key).map((l) => l.content).join("\n")).not.toContain("4417");
  // The ingress checker reads the owner's DM as unanswered (its reply is not a `re:`), which is this journey's set-up, not a fault.
  expect(h.check()).toEqual([`lost:${secret.id}`]);
};

const telegramGroupNotAddressed: JourneyRun = async ({ h, side }) => {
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
  // The owner was last active on this app, so their DM here is where plain output goes.
  scriptedSdk.script(answers());
  side.owner("hi");
  await h.idle();
  const dmBefore = textsIn(side, side.ownerChat);
  side.command("summon", "group");
  await h.idle();
  const ack = textsIn(side, side.groupChat);
  expect(ack).toHaveLength(1);
  scriptedSdk.script([{ text: "summoned answer" }, { result: "success" }]);
  const m = side.group("what did Olive say about the trip?", { addressed: true });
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

function attachmentIn(kind: "photo" | "pdf"): JourneyRun {
  return async ({ h, side }) => {
    scriptedSdk.script([{ text: "Got it." }, { result: "success" }]);
    const m = side.attachment(kind, kind === "photo" ? "look at this route" : "here is the plan");
    await h.idle();
    const input = scriptedSdk.inputsOn(OWNER_KEY).at(-1);
    // The model gets the bytes as a content block ahead of the words, with a marker naming the saved copy.
    expect(input?.blocks?.[0]).toBe(kind === "photo" ? "image" : "document");
    expect(input?.text).toContain(m.text);
    const saved = /\[(?:Sent an image|Sent a document)[^\]]*?(\/[^\]\s,]+)/.exec(input?.text ?? "")?.[1];
    expect(saved && existsSync(saved), `saved copy named in ${input?.text}`).toBe(true);
    expect(saved!.startsWith(mockConfig.workspaceDir)).toBe(true);
    // The inbox keeps the path, never the bytes.
    const row = h.disk().rows.find((r) => r.msgId === m.id);
    expect(row?.status).toBe("done");
    expect(textsIn(side, side.ownerChat)).toEqual(["Got it."]);
  };
}

const sendFailsOnce: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ text: "Retry me." }, { result: "success" }]);
  side.failSends("refused", 1);
  side.owner("ping");
  await h.idle();
  await h.advance(1_000);
  // Refused before anything went out: re-sent once, after the back-off; it lands once.
  expect(textsIn(side, side.ownerChat)).toEqual(["Retry me."]);
  expect(h.transcript(OWNER_KEY).at(-1)).toEqual({ role: "assistant", content: "Retry me." });
};

const sendFailsForGood: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ text: "This never arrives." }, { result: "success" }]);
  side.failSends("refused", 2);
  side.owner("ping");
  await h.idle();
  await h.advance(1_000);
  expect(textsIn(side, side.ownerChat)).toEqual([]);
  // Recorded as not delivered, and the next turn is told.
  expect(h.transcript(OWNER_KEY).at(-1)?.content).toMatch(/^\[delivery failed\]/);
  scriptedSdk.script([{ text: "Sorry, trying again." }, { result: "success" }]);
  side.owner("hello?");
  await h.idle();
  const prompt = h.prompts(OWNER_KEY).at(-1) ?? "";
  expect(prompt).toContain("This never arrives.");
  expect(prompt).toMatch(/not delivered|did not reach|delivery/i);
  expect(textsIn(side, side.ownerChat)).toEqual(["Sorry, trying again."]);
};

const sendAmbiguous: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ text: "Maybe twice?" }, { result: "success" }]);
  side.failSends("ambiguous", 1);
  side.owner("ping");
  await h.idle();
  await h.advance(5_000);
  // It went out, the answer did not come back: never re-sent, so never twice.
  expect(textsIn(side, side.ownerChat)).toEqual(["Maybe twice?"]);
};

const providerBusy: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ text: "Patience." }, { result: "success" }]);
  side.failSends("busy", 1);
  side.owner("ping");
  await h.idle();
  await h.advance(3_000);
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

const notificationToOwner: JourneyRun = async ({ h, side }) => {
  scriptedSdk.script([{ text: "hi" }, { result: "success" }], [{ text: "group hi" }, { result: "success" }]);
  side.owner("hello");
  await h.idle();
  // The owner speaks in a group last: the notice still goes to their DM.
  side.group("hello group", { addressed: true, fromOwner: true });
  await h.idle();
  const groupBefore = textsIn(side, side.groupChat);
  await h.agent.sendNotification(raw("Backup finished."));
  await h.idle();
  expect(textsIn(side, side.ownerChat).at(-1)).toBe("Backup finished.");
  expect(textsIn(side, side.groupChat)).toEqual(groupBefore);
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
    title: "NO_REPLY sends nothing and records no reply",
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
    title: "an allowlisted group addressing Tomo: the reply lands in the group, on the group's own session, without the owner's words",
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
    id: "send-fails-once",
    title: "a send refused once (nothing went out) is re-sent once and lands once",
    telegram: sendFailsOnce,
    imessage: sendFailsOnce,
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "send-fails-for-good",
    title: "a send refused twice: recorded as not delivered, and the next turn is told",
    telegram: sendFailsForGood,
    imessage: sendFailsForGood,
    web: { notApplicable: "the web channel publishes to its own process (no provider send to fail)" },
  },
  {
    id: "send-ambiguous",
    title: "a send that may have gone out is never re-sent",
    telegram: sendAmbiguous,
    imessage: sendAmbiguous,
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
    id: "notification-to-owner",
    title: "sendNotification reaches the owner's DM on the channel they use, never a group",
    telegram: notificationToOwner,
    imessage: notificationToOwner,
    web: { notCovered: "no browser test sends an owner notification" },
  },
];

/** The journey by id (the per-channel test files add journeys only their channel has: see there). */
export function journey(id: string): Journey {
  const j = JOURNEYS.find((x) => x.id === id);
  if (!j) throw new Error(`no journey ${id}`);
  return j;
}
