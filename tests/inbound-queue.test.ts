import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { InboundQueue, InboxCustody } = await import("../src/agent/inbound-queue.js");
type InboundQueueDeps = import("../src/agent/inbound-queue.js").InboundQueueDeps;
type InboundItem = import("../src/agent/inbound-batcher.js").InboundItem;
type Channel = import("../src/channels/types.js").Channel;
type PauseState = ReturnType<InboundQueueDeps["pauses"]["state"]>;

const OWNER = "dm:owner";
const UNKNOWN_GROUP = "-100";
const PAUSED_GROUP = "-200";

/**
 * InboundQueue.processInboundItems on fake parts: what it does with a group's
 * message when whether that group is paused is unknown (pauses.json could not
 * be read), beside a paused group's and the owner's own.
 */
function setup(pauses: Record<string, PauseState>) {
  const settled: Array<[string, string]> = [];
  const channel = { name: "telegram", settleMessage: (id: string, outcome: string) => { settled.push([id, outcome]); } } as unknown as Channel;
  const inbox = { markDone: vi.fn(), markStarted: vi.fn(() => []), markSelfRestart: vi.fn() };
  const handled: string[][] = [];
  const deps = {
    sessionQueue: { enqueue: async (_key: string, task: () => Promise<void>) => { await task(); } },
    router: { isAllowed: () => true, resolve: () => ({ sessionKey: OWNER, replyTarget: { channelName: "telegram", chatId: "1" } }) },
    pauses: { state: (key: string) => pauses[key] ?? "clear" },
    custody: new InboxCustody({ inbox: inbox as never, notifyOwner: async () => true }),
    transcript: { recordInboundItems: vi.fn() },
    deferredTurns: { place: () => 0, add: vi.fn(), drainForShutdown: () => [] },
    turns: {
      handleMessage: async (_channel: Channel, message: { id: string }) => { handled.push([message.id]); },
      handleBatchedMessages: async (items: InboundItem[]) => { handled.push(items.map((it) => it.message.id)); },
    },
    backgroundTurns: { runStoredBackgroundTurn: vi.fn() },
    taskRouting: { deliverToTask: vi.fn() },
    steering: { isBusy: () => false, maySteer: () => false, webSteers: () => false },
    routing: { isPassiveListenGroup: () => false },
    isStopping: () => false,
  } as unknown as InboundQueueDeps;
  const item = (id: string, chatId?: string): InboundItem => ({
    channel,
    message: { id, chatId: chatId ?? "1", text: id, senderName: "x", timestamp: 1, ...(chatId ? { isGroup: true } : {}) } as InboundItem["message"],
    resolution: { sessionKey: chatId ? `telegram:${chatId}` : OWNER, replyTarget: { channelName: "telegram", chatId: chatId ?? "1" } },
    inboxId: `row-${id}`,
  });
  const done = () => inbox.markDone.mock.calls.flatMap(([ids]) => ids as string[]);
  return { queue: new InboundQueue(deps), item, settled, handled, done };
}

describe("InboundQueue: a group whose pause is unknown", () => {
  it("its messages are neither run nor dropped: not settled, their inbox rows not marked done", async () => {
    const s = setup({ [`telegram:${UNKNOWN_GROUP}`]: "unknown" });
    await s.queue.processInboundItems([s.item("g1", UNKNOWN_GROUP), s.item("g2", UNKNOWN_GROUP)]);
    expect(s.handled).toEqual([]);
    expect(s.settled).toEqual([]);
    expect(s.done()).toEqual([]);
  });

  it("held beside the rest of its batch, which runs; a paused group's message is refused and done", async () => {
    const s = setup({ [`telegram:${UNKNOWN_GROUP}`]: "unknown", [`telegram:${PAUSED_GROUP}`]: "paused" });
    // On the owner's session: a summoned group's messages share a batch with the owner's own.
    const onOwner = (it: InboundItem): InboundItem => ({ ...it, resolution: { ...it.resolution, sessionKey: OWNER } });
    await s.queue.processInboundItems([onOwner(s.item("g1", UNKNOWN_GROUP)), s.item("o1"), onOwner(s.item("p1", PAUSED_GROUP))]);
    expect(s.handled).toEqual([["o1"]]);
    expect(s.settled).toEqual([["p1", "refused"]]);
    expect(s.done().sort()).toEqual(["row-o1", "row-p1"]);
  });
});
