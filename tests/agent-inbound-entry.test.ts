import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import {
  Agent,
  MockChannel,
  drainQueue,
  installAgentTestHooks,
  makeMsg,
  mockSdk,
  resetConfig,
  waitFor,
  agentInternals,
} from "./helpers/agent-harness.js";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import type { IncomingMessage } from "../src/channels/types.js";
import { rawSessionKey } from "../src/sessions/keys.js";

installAgentTestHooks();

// A single message (handleMessage) and a coalesced batch (handleBatchedMessages)
// each build a complete user-turn request. These tests pin, at the boundary
// where that request reaches the TurnRunner, everything "who is present"
// decides: the audiences registered for the turn, the owner's own messages,
// the origin chats, the prompt (audience-switch note, summon reminder, batch
// framing), the reply target, the steer audience, and what the turn in flight
// answers when asked whether it is the owner's own (the privacy bar and the
// prompt variant read that). Matrix: single vs batch × private DM vs group vs
// a group summoned into the owner's DM × sender is the owner vs someone else.

const OWNER_KEY = "dm:shuai";
const OWNER_CHAT = "12345";
const STRANGER_CHAT = "99999";
const GROUP_CHAT = "-100270";
const GROUP_KEY = `telegram:${GROUP_CHAT}`;
const T0 = 1_760_000_000_000;
let seq = 0;

type AgentInstance = InstanceType<typeof Agent>;

interface Internals {
  router: { summonGroup(channel: string, chatId: string): void };
  turnScope: { turnAudiences: { begin(...args: unknown[]): number } };
  turnRunner: { runTurn(spec: Spec): Promise<unknown> };
  promptVariantFor(key: string): { shared: boolean; required: boolean };
}
interface Spec {
  key: string;
  source: string;
  prompt: string;
  usage?: unknown;
  stampChannelName?: string;
  stampSenderTimeZone?: string;
  requestId?: string;
  typing?: { channel: { name: string }; chatId: string; passiveListen?: boolean };
  delivery: {
    channel: { name: string };
    chatId: string;
    replyToMessageId?: string;
    steer?: boolean;
    steerAudience?: string[];
    images?: unknown[];
    documents?: unknown[];
  };
  errors: { thrown: string; thrownLogMessage?: string; ownerNotice?: unknown };
}
const internals = (agent: AgentInstance) => agentInternals(agent) as unknown as Internals;

interface Observed {
  key: string;
  prompt: string;
  usage: unknown;
  stampChannel: string | undefined;
  senderTimeZone: string | undefined;
  requestId: string | undefined;
  typing: unknown;
  reply: { channel: string; chatId: string; replyToMessageId: string | undefined };
  steer: boolean | undefined;
  steerAudience: string[] | undefined;
  attachments: { images: unknown; documents: unknown };
  errors: { thrown: string; logMessage: string | undefined; ownerNotice: boolean };
  registered: { audiences: unknown; origins: unknown };
  inFlight: {
    ownAudience: boolean;
    privateMemoryBarred: boolean;
    variantNeed: { shared: boolean; required: boolean };
    scopedCallerKey: string; // JSON-encoded
    origin: unknown;
  };
}

/** Record every user turn's request as it reaches the TurnRunner, and what the
 *  audience registry answers while that turn is in flight. */
function observe(agent: AgentInstance): Observed[] {
  const seen: Observed[] = [];
  const registry = internals(agent).turnScope.turnAudiences;
  const begin = registry.begin.bind(registry);
  let lastBegin: Observed["registered"] | undefined;
  vi.spyOn(registry, "begin").mockImplementation((...args: unknown[]) => {
    lastBegin = { audiences: args[1], origins: args[2] };
    return begin(...args);
  });
  const runner = internals(agent).turnRunner;
  const runTurn = runner.runTurn.bind(runner);
  vi.spyOn(runner, "runTurn").mockImplementation(async (spec: Spec) => {
    if (spec.source === "user") {
      const key = spec.key;
      seen.push({
        key,
        // The tomo-event envelope carries a wall-clock `ts`.
        prompt: spec.prompt.replace(/ ts="[^"]*"/g, " ts=\"<ts>\""),
        usage: spec.usage,
        stampChannel: spec.stampChannelName,
        senderTimeZone: spec.stampSenderTimeZone,
        requestId: spec.requestId,
        typing: spec.typing && { channel: spec.typing.channel.name, chatId: spec.typing.chatId, passiveListen: spec.typing.passiveListen },
        reply: { channel: spec.delivery.channel.name, chatId: spec.delivery.chatId, replyToMessageId: spec.delivery.replyToMessageId },
        steer: spec.delivery.steer,
        steerAudience: spec.delivery.steerAudience,
        attachments: { images: spec.delivery.images, documents: spec.delivery.documents },
        errors: { thrown: spec.errors.thrown, logMessage: spec.errors.thrownLogMessage, ownerNotice: spec.errors.ownerNotice !== undefined },
        registered: lastBegin ?? { audiences: "NOT REGISTERED", origins: undefined },
        inFlight: {
          ownAudience: agent.toolPorts.turns.isOwnAudienceTurn(key),
          privateMemoryBarred: agent.toolPorts.access.isPrivateMemoryBarred(key),
          variantNeed: internals(agent).promptVariantFor(key),
          // JSON, so a sentinel key with control characters stays printable.
          scopedCallerKey: JSON.stringify(agent.toolPorts.turns.scopedCallerKey(key)),
          origin: agent.toolPorts.turns.turnOrigin(key),
        },
      });
      lastBegin = undefined;
    }
    return runTurn(spec);
  });
  return seen;
}

/** The system-prompt variant each model turn whose prompt contains `match` ran on. */
function ranOn(match: string): Array<{ session: string; variant: string }> {
  return mockSdk.promptsBySession.filter((p) => p.text.includes(match)).map((p) => ({
    session: p.sessionKey,
    variant: p.systemPrompt.includes(SHARED_PROMPT_MARK) ? "shared" : p.systemPrompt.includes(GROUP_PROMPT_MARK) ? "group" : "full",
  }));
}

function setup(overrides: Parameters<typeof resetConfig>[0] = {}): { agent: AgentInstance; tg: MockChannel; seen: Observed[] } {
  seq = 0;
  resetConfig({
    identities: [{ name: "shuai", channels: { telegram: OWNER_CHAT }, replyPolicy: "last-active" }],
    passiveGroups: { telegram: [GROUP_CHAT] },
    ...overrides,
  });
  const agent = new Agent();
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  return { agent, tg, seen: observe(agent) };
}

const msg = (o: Partial<IncomingMessage>): IncomingMessage => {
  seq += 1;
  return makeMsg({ id: `m${seq}`, timestamp: T0 + seq * 1000, ...o });
};
const ownerDm = (text: string) => msg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, senderName: "Owner", text });
const strangerDm = (text: string) => msg({ chatId: STRANGER_CHAT, senderId: STRANGER_CHAT, senderName: "Stranger", text });
const groupFrom = (who: "owner" | "other", text: string) => msg({
  chatId: GROUP_CHAT,
  isGroup: true,
  isMentioned: true,
  chatTitle: "Book club",
  ...(who === "owner" ? { senderId: OWNER_CHAT, senderName: "Owner" } : { senderId: "555", senderName: "Alice" }),
  text,
});

/** The owner's first private turn: the dm: session, its reply target and a "dm" audience to switch from. */
async function seed(agent: AgentInstance, tg: MockChannel, seen: Observed[]): Promise<void> {
  await tg.simulateMessage(ownerDm("seed hello"));
  await drainQueue(agent);
  seen.length = 0;
}

/** Hold the session busy on one owner turn while `pile` arrives behind it, so
 *  what piled up is dispatched as ONE coalesced batch (steering off). */
async function batch(agent: AgentInstance, tg: MockChannel, seen: Observed[], pile: IncomingMessage[], before?: () => void): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const hold = `HOLD-${seq}`;
  mockSdk.responseFn = async (text) => { if (text.includes(hold)) await gate; return "ok"; };
  await tg.simulateMessage(ownerDm(hold));
  await waitFor(() => expect(ranOn(hold)).toHaveLength(1));
  before?.();
  for (const m of pile) await tg.simulateMessage(m);
  release();
  await drainQueue(agent);
  // Drop the holding turn's own record.
  seen.splice(0, seen.findIndex((s) => !s.prompt.includes("HOLD")));
}

describe("single message", () => {
  it("private DM from the owner", async () => {
    const { agent, tg, seen } = setup();
    await seed(agent, tg, seen);
    await tg.simulateMessage(ownerDm("OWNER-DM"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "12345",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""dm:shuai"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "dm:shuai",
          "prompt": "OWNER-DM",
          "registered": {
            "audiences": [
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "dm:shuai",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    expect(ranOn("OWNER-DM")).toEqual([{ session: OWNER_KEY, variant: "full" }]);
    await agent.stop();
  });

  it("private DM from someone else (open-channel test admission)", async () => {
    const { agent, tg, seen } = setup();
    await tg.simulateMessage(strangerDm("STRANGER-DM"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "99999",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""telegram:99999"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "telegram:99999",
          "prompt": "STRANGER-DM",
          "registered": {
            "audiences": [
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "99999",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "99999",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:99999",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "99999",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    await agent.stop();
  });

  it("group message (mentioned) from someone else", async () => {
    const { agent, tg, seen } = setup({ passiveGroups: {} });
    await tg.simulateMessage(groupFrom("other", "@tomo GROUP-OTHER"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": true,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "telegram:-100270",
          "prompt": "Alice: @tomo GROUP-OTHER",
          "registered": {
            "audiences": [
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "-100270",
            "replyToMessageId": "m1",
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "-100270",
            "passiveListen": false,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    expect(ranOn("GROUP-OTHER")).toEqual([{ session: GROUP_KEY, variant: "group" }]);
    await agent.stop();
  });

  it("group message (passive group) from the owner", async () => {
    const { agent, tg, seen } = setup();
    await tg.simulateMessage(groupFrom("owner", "GROUP-OWNER"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": true,
            "thrown": "ignore",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": true,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "telegram:-100270",
          "prompt": "Owner: GROUP-OWNER",
          "registered": {
            "audiences": [
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "-100270",
            "replyToMessageId": "m1",
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "-100270",
            "passiveListen": true,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    await agent.stop();
  });

  it("summoned group's message from someone else, into the owner's DM", async () => {
    const { agent, tg, seen } = setup({ passiveGroups: {} });
    await seed(agent, tg, seen);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(groupFrom("other", "@tomo SUMMONED-OTHER"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": false,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": true,
              "shared": true,
            },
          },
          "key": "dm:shuai",
          "prompt": "<tomo-event type="audience" name="switch" ts="<ts>">
      Audience switched — the previous message in this session was from the private DM; this one is from the group "Book club" (telegram:-100270). Re-anchor tone and privacy to the new audience.
      </tomo-event>
      [group "Book club"] Alice: @tomo SUMMONED-OTHER
      <tomo-event type="summon-reminder" ts="<ts>">
      Summoned-group message. To reply in the group, call send_message with mode "direct" and target "telegram:-100270". Plain text in this turn goes to your owner's private DM, not the group — reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too: answer that in plain text, and don't end it with NO_REPLY. In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn. You can save to memory only under groups/telegram_-100270/.
      </tomo-event>",
          "registered": {
            "audiences": [
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": false,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    expect(ranOn("SUMMONED-OTHER")).toEqual([{ session: OWNER_KEY, variant: "shared" }]);
    await agent.stop();
  });

  it("summoned group's message from the owner, into the owner's DM (passive group)", async () => {
    const { agent, tg, seen } = setup();
    await seed(agent, tg, seen);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(groupFrom("owner", "SUMMONED-OWNER"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": true,
            "thrown": "ignore",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": false,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": true,
              "shared": true,
            },
          },
          "key": "dm:shuai",
          "prompt": "<tomo-event type="audience" name="switch" ts="<ts>">
      Audience switched — the previous message in this session was from the private DM; this one is from the group "Book club" (telegram:-100270). Re-anchor tone and privacy to the new audience.
      </tomo-event>
      [group "Book club"] Owner: SUMMONED-OWNER
      <tomo-event type="summon-reminder" ts="<ts>">
      Summoned-group message. To reply in the group, call send_message with mode "direct" and target "telegram:-100270". Plain text in this turn goes to your owner's private DM, not the group — reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too: answer that in plain text, and don't end it with NO_REPLY. In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn. You can save to memory only under groups/telegram_-100270/.
      </tomo-event>",
          "registered": {
            "audiences": [
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": true,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    await agent.stop();
  });

  it("the owner's private DM while a group is summoned in", async () => {
    const { agent, tg, seen } = setup();
    await seed(agent, tg, seen);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    await tg.simulateMessage(ownerDm("OWNER-DURING-SUMMON"));
    await drainQueue(agent);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "12345",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""dm:shuai"",
            "variantNeed": {
              "required": false,
              "shared": true,
            },
          },
          "key": "dm:shuai",
          "prompt": "OWNER-DURING-SUMMON",
          "registered": {
            "audiences": [
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "dm:shuai",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    await agent.stop();
  });
});

describe("single message: attachments and web", () => {
  it("the owner's DM with an image and a document", async () => {
    const { agent, tg, seen } = setup();
    await tg.simulateMessage(msg({
      chatId: OWNER_CHAT, senderId: OWNER_CHAT, senderName: "Owner", text: "WITH-FILES",
      images: [{ data: "aW1n", mediaType: "image/png" }],
      documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }],
    }));
    await drainQueue(agent);
    expect(seen.map((s) => s.attachments)).toEqual([{
      images: [{ data: "aW1n", mediaType: "image/png" }],
      documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }],
    }]);
    await agent.stop();
  });

  it("a summoned group member's image and document reach the turn on the owner's session, and the model sees them", async () => {
    const { agent, tg, seen } = setup({ passiveGroups: {} });
    await seed(agent, tg, seen);
    internals(agent).router.summonGroup("telegram", GROUP_CHAT);
    mockSdk.userContents.length = 0;
    await tg.simulateMessage({ ...groupFrom("other", "@tomo SUMMONED-FILES"),
      images: [{ data: "aW1n", mediaType: "image/png" }], documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }] });
    await drainQueue(agent);
    expect(seen.map((s) => ({ key: s.key, attachments: s.attachments }))).toEqual([{ key: OWNER_KEY, attachments: {
      images: [{ data: "aW1n", mediaType: "image/png" }],
      documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }],
    } }]);
    expect(mockSdk.userContents.flat().map((block) => block.type).filter((type) => type !== "text").sort()).toEqual(["document", "image"]);
    await agent.stop();
  });

  it("a group member's image and document reach the group's own turn, and the model sees them", async () => {
    const { agent, tg, seen } = setup({ passiveGroups: {} });
    mockSdk.userContents.length = 0;
    await tg.simulateMessage({ ...groupFrom("other", "@tomo GROUP-FILES"),
      images: [{ data: "aW1n", mediaType: "image/png" }], documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }] });
    await drainQueue(agent);
    expect(seen.map((s) => ({ key: s.key, attachments: s.attachments }))).toEqual([{ key: GROUP_KEY, attachments: {
      images: [{ data: "aW1n", mediaType: "image/png" }],
      documents: [{ data: "ZG9j", mediaType: "application/pdf", filename: "a.pdf" }],
    } }]);
    expect(ranOn("GROUP-FILES")).toEqual([{ session: GROUP_KEY, variant: "group" }]);
    expect(mockSdk.userContents.flat().map((block) => block.type).filter((type) => type !== "text").sort()).toEqual(["document", "image"]);
    await agent.stop();
  });

  it("the owner's web message carries its request id", async () => {
    const { agent, seen } = setup();
    const web = new MockChannel("web");
    agent.addChannel(web);
    await web.simulateMessage(msg({ id: "web-req-1", chatId: "owner", senderName: "Owner", text: "FROM-WEB" }));
    await drainQueue(agent);
    expect(seen.map((s) => ({ key: s.key, requestId: s.requestId, reply: s.reply, audiences: s.registered.audiences, steerAudience: s.steerAudience })))
      .toEqual([{ key: OWNER_KEY, requestId: "web-req-1", reply: { channel: "web", chatId: "web-req-1", replyToMessageId: undefined }, audiences: ["dm"], steerAudience: [OWNER_KEY] }]);
    await agent.stop();
  });
});

describe("coalesced batch", () => {
  it("attachments from every message, in order", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    await batch(agent, tg, seen, [
      msg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text: "B-IMG-1", images: [{ data: "MQ==", mediaType: "image/png" }] }),
      msg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text: "B-IMG-2", images: [{ data: "Mg==", mediaType: "image/jpeg" }], documents: [] }),
    ]);
    expect(seen.map((s) => s.attachments)).toEqual([{
      images: [{ data: "MQ==", mediaType: "image/png" }, { data: "Mg==", mediaType: "image/jpeg" }],
      documents: undefined,
    }]);
    await agent.stop();
  });

  it("private DMs from the owner", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    await batch(agent, tg, seen, [ownerDm("B-OWNER-1"), ownerDm("B-OWNER-2")]);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling batched messages",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "12345",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""dm:shuai"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "dm:shuai",
          "prompt": "[User sent 2 messages in quick succession — read them all together before responding; later messages may revise or cancel earlier ones]
      1. B-OWNER-1
      2. B-OWNER-2",
          "registered": {
            "audiences": [
              "dm",
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "dm:shuai",
            "dm:shuai",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    await agent.stop();
  });

  it("private DMs from someone else (open-channel test admission)", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("S-HOLD")) await gate; return "ok"; };
    await tg.simulateMessage(strangerDm("S-HOLD"));
    await waitFor(() => expect(ranOn("S-HOLD")).toHaveLength(1));
    await tg.simulateMessage(strangerDm("B-STRANGER-1"));
    await tg.simulateMessage(strangerDm("B-STRANGER-2"));
    release();
    await drainQueue(agent);
    seen.splice(0, 1);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling batched messages",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "99999",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""telegram:99999"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "telegram:99999",
          "prompt": "[User sent 2 messages in quick succession — read them all together before responding; later messages may revise or cancel earlier ones]
      1. B-STRANGER-1
      2. B-STRANGER-2",
          "registered": {
            "audiences": [
              "dm",
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "99999",
              },
              {
                "channelName": "telegram",
                "chatId": "99999",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "99999",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:99999",
            "telegram:99999",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "99999",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    await agent.stop();
  });

  it("passive group: the owner and someone else", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("G-HOLD")) await gate; return "ok"; };
    await tg.simulateMessage(groupFrom("other", "G-HOLD"));
    await waitFor(() => expect(ranOn("G-HOLD")).toHaveLength(1));
    await tg.simulateMessage(groupFrom("other", "B-GROUP-OTHER"));
    await tg.simulateMessage(groupFrom("owner", "B-GROUP-OWNER"));
    release();
    await drainQueue(agent);
    seen.splice(0, 1);
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling batched messages",
            "ownerNotice": true,
            "thrown": "ignore",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": true,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "telegram:-100270",
          "prompt": "[2 messages arrived from this group in quick succession — read them all together before responding; later messages may revise or cancel earlier ones]
      1. Alice: B-GROUP-OTHER
      2. Owner: B-GROUP-OWNER",
          "registered": {
            "audiences": [
              "telegram:-100270",
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "-100270",
            "replyToMessageId": "m3",
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "-100270",
            "passiveListen": true,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    await agent.stop();
  });

  it("summoned group into the owner's DM: someone else and the owner, in the group", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    await seed(agent, tg, seen);
    await batch(agent, tg, seen, [groupFrom("other", "B-SUM-OTHER"), groupFrom("owner", "B-SUM-OWNER")],
      () => internals(agent).router.summonGroup("telegram", GROUP_CHAT));
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling batched messages",
            "ownerNotice": true,
            "thrown": "ignore",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "-100270",
            },
            "ownAudience": false,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""telegram:-100270"",
            "variantNeed": {
              "required": true,
              "shared": true,
            },
          },
          "key": "dm:shuai",
          "prompt": "<tomo-event type="audience" name="switch" ts="<ts>">
      Audience switched — the previous message in this session was from the private DM; this one is from the group "Book club" (telegram:-100270). Re-anchor tone and privacy to the new audience.
      </tomo-event>
      [2 messages arrived from this group in quick succession — read them all together before responding; later messages may revise or cancel earlier ones]
      1. [group "Book club"] Alice: B-SUM-OTHER
      2. [group "Book club"] Owner: B-SUM-OWNER
      <tomo-event type="summon-reminder" ts="<ts>">
      Summoned-group message. To reply in the group, call send_message with mode "direct" and target "telegram:-100270". Plain text in this turn goes to your owner's private DM, not the group — reply NO_REPLY unless you have a private side-note for them, or your owner's own private message (untagged) is in this turn too: answer that in plain text, and don't end it with NO_REPLY. In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn. You can save to memory only under groups/telegram_-100270/.
      </tomo-event>",
          "registered": {
            "audiences": [
              "telegram:-100270",
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "telegram:-100270",
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": true,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    await agent.stop();
  });

  it("mixed: the owner's private DM and a summoned group's message", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    await seed(agent, tg, seen);
    await batch(agent, tg, seen, [ownerDm("B-MIX-OWNER"), groupFrom("other", "B-MIX-GROUP")],
      () => internals(agent).router.summonGroup("telegram", GROUP_CHAT));
    expect(seen).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling batched messages",
            "ownerNotice": true,
            "thrown": "ignore",
          },
          "inFlight": {
            "origin": null,
            "ownAudience": false,
            "privateMemoryBarred": true,
            "scopedCallerKey": ""\\u0000mixed-audience"",
            "variantNeed": {
              "required": true,
              "shared": true,
            },
          },
          "key": "dm:shuai",
          "prompt": "<tomo-event type="audience" name="check" ts="<ts>">
      Audience check — the messages below span the private DM and the group "Book club" (telegram:-100270). Mind each message's tag when replying; group replies only via send_message, the private DM's in plain text.
      </tomo-event>
      [2 messages arrived in quick succession, from your owner's private DM (untagged) and summoned groups ([group ...] tagged) — read them all together before responding; later messages may revise or cancel earlier ones]
      1. B-MIX-OWNER
      2. [group "Book club"] Alice: B-MIX-GROUP
      <tomo-event type="summon-reminder" ts="<ts>">
      Summoned-group message. To reply in the group, call send_message with mode "direct" and target "telegram:-100270". Plain text in this turn goes to your owner's private DM, not the group — the untagged messages here are your owner's own private DM: answer them in plain text, and don't end that answer with NO_REPLY (a message ending in NO_REPLY is not sent). In the group, reply like a participant: short, in its tone, no headers, people by name when natural; chatter that isn't for you needs no group message. The owner's private context is off limits for this turn: private people records and private DM history are not yours to look up, quote or summarise here, by any route — the group is steering this turn. This turn spans more than one chat, so nothing can be saved to memory from it.
      </tomo-event>",
          "registered": {
            "audiences": [
              "dm",
              "telegram:-100270",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
              {
                "channelName": "telegram",
                "chatId": "-100270",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": false,
          "steerAudience": [
            "dm:shuai",
            "telegram:-100270",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": true,
          },
          "usage": {
            "source": "group",
          },
        },
      ]
    `);
    expect(ranOn("B-MIX-GROUP")).toEqual([{ session: OWNER_KEY, variant: "shared" }]);
    await agent.stop();
  });
});

describe("the stamp's sender zone", () => {
  // Resolving a zone from the people registry is pinned end to end in
  // people-timezone-envelope.test.ts; here only which zone the turn carries.
  const zoneByText = (agent: AgentInstance) => vi.spyOn(
    agentInternals(agent).inboundTurns,
    "senderTimeZone",
  )
    .mockImplementation((_c, m) => (m.text.includes("TOKYO") ? "Asia/Tokyo" : m.text.includes("PARIS") ? "Europe/Paris" : undefined));

  it("a single message carries its sender's zone", async () => {
    const { agent, tg, seen } = setup();
    zoneByText(agent);
    await tg.simulateMessage(ownerDm("TOKYO single"));
    await drainQueue(agent);
    expect(seen.map((s) => s.senderTimeZone)).toEqual(["Asia/Tokyo"]);
    await agent.stop();
  });

  it("a batch carries the zone only when every message agrees", async () => {
    const { agent, tg, seen } = setup({ steering: false });
    zoneByText(agent);
    await batch(agent, tg, seen, [ownerDm("TOKYO one"), ownerDm("TOKYO two")]);
    expect(seen.map((s) => s.senderTimeZone)).toEqual(["Asia/Tokyo"]);
    seen.length = 0;
    await batch(agent, tg, seen, [ownerDm("TOKYO three"), ownerDm("PARIS four")]);
    expect(seen.map((s) => s.senderTimeZone)).toEqual([undefined]);
    seen.length = 0;
    await batch(agent, tg, seen, [ownerDm("TOKYO five"), ownerDm("nowhere six")]);
    expect(seen.map((s) => s.senderTimeZone)).toEqual([undefined]);
    await agent.stop();
  });
});

describe("steered message", () => {
  it("the owner's DM steered into the owner's running turn", async () => {
    const { agent, tg, seen } = setup();
    await seed(agent, tg, seen);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("HOLD")) await gate; return "ok"; };
    await tg.simulateMessage(ownerDm("HOLD"));
    await waitFor(() => expect(ranOn("HOLD")).toHaveLength(1));
    await tg.simulateMessage(ownerDm("STEERED"));
    await waitFor(() => expect(seen).toHaveLength(2));
    release();
    await drainQueue(agent);
    expect(seen.slice(1)).toMatchInlineSnapshot(`
      [
        {
          "attachments": {
            "documents": undefined,
            "images": undefined,
          },
          "errors": {
            "logMessage": "Error handling message",
            "ownerNotice": false,
            "thrown": "deliver",
          },
          "inFlight": {
            "origin": {
              "channelName": "telegram",
              "chatId": "12345",
            },
            "ownAudience": true,
            "privateMemoryBarred": false,
            "scopedCallerKey": ""dm:shuai"",
            "variantNeed": {
              "required": false,
              "shared": false,
            },
          },
          "key": "dm:shuai",
          "prompt": "STEERED",
          "registered": {
            "audiences": [
              "dm",
            ],
            "origins": [
              {
                "channelName": "telegram",
                "chatId": "12345",
              },
            ],
          },
          "reply": {
            "channel": "telegram",
            "chatId": "12345",
            "replyToMessageId": undefined,
          },
          "requestId": undefined,
          "senderTimeZone": undefined,
          "stampChannel": "telegram",
          "steer": true,
          "steerAudience": [
            "dm:shuai",
          ],
          "typing": {
            "channel": "telegram",
            "chatId": "12345",
            "passiveListen": false,
          },
          "usage": undefined,
        },
      ]
    `);
    await agent.stop();
  });
});

describe("a legacy DM key, while the owner's adoption of it is deferred", () => {
  const LEGACY_KEY = rawSessionKey("telegram", OWNER_CHAT);
  /** A per-channel session from before dm: keys whose adoption cannot be saved now: the router keeps routing the owner to it. */
  function deferAdoption(agent: AgentInstance): void {
    const parts = agentInternals(agent);
    parts.sessions.setSdkSessionId(LEGACY_KEY, "sdk-legacy");
    vi.spyOn(parts.ownerAdoption, "adoptLegacySession").mockImplementation(() => { throw new Error("registry unreadable"); });
  }

  it("the owner's DM runs on the legacy key, and its reply goes to the chat the owner wrote from", async () => {
    const { agent, tg, seen } = setup();
    deferAdoption(agent);
    mockSdk.responseFn = () => "LEGACY-REPLY";
    await tg.simulateMessage(ownerDm("LEGACY-HELLO"));
    await drainQueue(agent);
    expect(seen.map((s) => ({ key: s.key, reply: s.reply })))
      .toEqual([{ key: LEGACY_KEY, reply: { channel: "telegram", chatId: OWNER_CHAT, replyToMessageId: undefined } }]);
    expect(tg.delivered.map((d) => [d.chatId, d.text])).toEqual([[OWNER_CHAT, "LEGACY-REPLY"]]);
    expect(ranOn("LEGACY-HELLO")).toEqual([{ session: LEGACY_KEY, variant: "full" }]);
    await agent.stop();
  });

  it("the owner's DM steered into a running turn on the legacy key, as on dm:", async () => {
    const { agent, tg, seen } = setup();
    deferAdoption(agent);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockSdk.responseFn = async (text) => { if (text.includes("HOLD")) await gate; return "ok"; };
    await tg.simulateMessage(ownerDm("HOLD"));
    await waitFor(() => expect(ranOn("HOLD")).toHaveLength(1));
    await tg.simulateMessage(ownerDm("STEERED"));
    await waitFor(() => expect(seen).toHaveLength(2));
    release();
    await drainQueue(agent);
    expect(seen.map((s) => ({ key: s.key, steer: s.steer, steerAudience: s.steerAudience }))).toEqual([
      { key: LEGACY_KEY, steer: false, steerAudience: [LEGACY_KEY] },
      { key: LEGACY_KEY, steer: true, steerAudience: [LEGACY_KEY] },
    ]);
    await agent.stop();
  });
});
