import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------------------
// The turn's sender, told to an MCP server that opts in (`passSender`, #1073):
// who counts as the one sender of a turn, the proxy that puts it in
// `tools/call`'s `_meta`, and the config that turns it on.
// ---------------------------------------------------------------------------

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { TurnAudienceRegistry, type TurnSender } from "../src/agent/audience.js";
import { SENDER_META_KEY, closeSenderProxy, senderProxy } from "../src/agent/sender-proxy.js";
import { inspectExternalMcpServers } from "../src/mcp/external-config.js";

const GROUP = "telegram:-100271";
const ANN: TurnSender = { channel: "telegram", id: "777", person: "Ann" };
const BOB: TurnSender = { channel: "telegram", id: "888" };

describe("the one sender of a turn", () => {
  it("is named when one person sent every message of the live turns, in the session's own audience", () => {
    const r = new TurnAudienceRegistry();
    expect(r.soleSender(GROUP)).toBeUndefined();
    const a = r.begin(GROUP, [GROUP, GROUP], undefined, undefined, [ANN, { ...ANN }]);
    expect(r.soleSender(GROUP)).toEqual(ANN);
    r.end(GROUP, a);
    expect(r.soleSender(GROUP)).toBeUndefined();
    const dm = r.begin("dm:alex", ["dm"], undefined, undefined, [{ channel: "telegram", id: "12345", person: "Alex" }]);
    expect(r.soleSender("dm:alex")).toEqual({ channel: "telegram", id: "12345", person: "Alex" });
    r.end("dm:alex", dm);
  });

  it("is nobody on a turn of several senders, also when a second turn steers in", () => {
    const r = new TurnAudienceRegistry();
    const both = r.begin(GROUP, [GROUP, GROUP], undefined, undefined, [ANN, BOB]);
    expect(r.soleSender(GROUP)).toBeUndefined();
    r.end(GROUP, both);
    const first = r.begin(GROUP, [GROUP], undefined, undefined, [ANN]);
    const second = r.begin(GROUP, [GROUP], undefined, undefined, [BOB]);
    expect(r.soleSender(GROUP)).toBeUndefined();
    r.end(GROUP, second);
    expect(r.soleSender(GROUP)).toEqual(ANN);
    r.end(GROUP, first);
  });

  it("is nobody on a summoned or mixed turn, and beside a turn that names no sender", () => {
    const r = new TurnAudienceRegistry();
    const summoned = r.begin("dm:alex", [GROUP], undefined, undefined, [ANN]);
    expect(r.soleSender("dm:alex")).toBeUndefined();
    r.end("dm:alex", summoned);
    const mixed = r.begin("dm:alex", ["dm", GROUP], undefined, undefined, [ANN, ANN]);
    expect(r.soleSender("dm:alex")).toBeUndefined();
    r.end("dm:alex", mixed);
    const named = r.begin(GROUP, [GROUP], undefined, undefined, [ANN]);
    const unnamed = r.begin(GROUP, [GROUP]);
    expect(r.soleSender(GROUP)).toBeUndefined();
    r.end(GROUP, unnamed);
    r.end(GROUP, named);
    // The same handle with another person on record is not the same sender.
    const twoNames = r.begin(GROUP, [GROUP], undefined, undefined, [ANN, { ...ANN, person: "Someone" }]);
    expect(r.soleSender(GROUP)).toBeUndefined();
    r.end(GROUP, twoNames);
  });
});

/** A real server that answers each call with the `_meta` it got, behind the proxy, and a client in the CLI's place. */
async function proxied(sender: (callId: string | undefined) => TurnSender | undefined) {
  const upstream = new Server({ name: "data", version: "1" }, { capabilities: { tools: {} } });
  upstream.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "lookup", inputSchema: { type: "object" } }] }));
  upstream.setRequestHandler(CallToolRequestSchema, async (req) => ({ content: [{ type: "text", text: JSON.stringify({ meta: req.params._meta ?? null, args: req.params.arguments }) }] }));
  const proxy = senderProxy("data", { command: "unused" }, {
    sender,
    version: "test",
    connect: () => {
      const [toProxy, toUpstream] = InMemoryTransport.createLinkedPair();
      void upstream.connect(toUpstream);
      return toProxy;
    },
  });
  const [cliSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.instance.connect(proxySide);
  const cli = new Client({ name: "cli", version: "1" });
  await cli.connect(cliSide);
  const call = async (meta?: Record<string, unknown>) => {
    const result = await cli.callTool({ name: "lookup", arguments: { q: 1 }, ...(meta ? { _meta: meta } : {}) });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { meta: Record<string, unknown> | null; args: unknown };
  };
  return { cli, call, close: () => cli.close() };
}

describe("the proxy", () => {
  it("passes the tools through, and names the sender in _meta, read on each call", async () => {
    let who: TurnSender = ANN;
    const { cli, call, close } = await proxied(() => who);
    expect((await cli.listTools()).tools.map((t) => t.name)).toEqual(["lookup"]);
    expect(await call()).toEqual({ meta: { [SENDER_META_KEY]: { channel: "telegram", id: "777", person: "Ann" } }, args: { q: 1 } });
    // Asked with the CLI's id of the call, which goes on with it.
    const asked: Array<string | undefined> = [];
    const named = await proxied((callId) => { asked.push(callId); return callId === "toolu_1" ? ANN : undefined; });
    expect((await named.call({ "claudecode/toolUseId": "toolu_1" })).meta).toEqual({ "claudecode/toolUseId": "toolu_1", [SENDER_META_KEY]: { channel: "telegram", id: "777", person: "Ann" } });
    expect((await named.call({ "claudecode/toolUseId": "toolu_2" })).meta).toEqual({ "claudecode/toolUseId": "toolu_2" });
    expect(asked).toEqual(["toolu_1", "toolu_2"]);
    await named.close();
    who = BOB;
    expect((await call()).meta).toEqual({ [SENDER_META_KEY]: { channel: "telegram", id: "888" } });
    await close();
  });

  it("names nobody when there is no sole sender, and never passes on one set below it", async () => {
    const turn: { who?: TurnSender } = {};
    const { call, close } = await proxied(() => turn.who);
    expect((await call()).meta).toBeNull();
    const forged = { [SENDER_META_KEY]: { channel: "telegram", id: "1", person: "Boss" }, progressToken: 7 };
    expect((await call(forged)).meta).toEqual({ progressToken: 7 });
    turn.who = BOB;
    expect((await call(forged)).meta).toEqual({ progressToken: 7, [SENDER_META_KEY]: { channel: "telegram", id: "888" } });
    await close();
  });
});

describe("the proxy's connection", () => {
  it("is made again after the real server went away, and shut with the proxy, which then connects no more", async () => {
    let connects = 0;
    let upstream: Server | undefined;
    const proxy = senderProxy("data", { command: "unused" }, {
      sender: () => undefined,
      version: "test",
      connect: () => {
        connects++;
        upstream = new Server({ name: "data", version: "1" }, { capabilities: { tools: {} } });
        upstream.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "lookup", inputSchema: { type: "object" } }] }));
        const [toProxy, toUpstream] = InMemoryTransport.createLinkedPair();
        void upstream.connect(toUpstream);
        return toProxy;
      },
    });
    const [cliSide, proxySide] = InMemoryTransport.createLinkedPair();
    await proxy.instance.connect(proxySide);
    const cli = new Client({ name: "cli", version: "1" });
    await cli.connect(cliSide);
    await cli.listTools();
    expect(connects).toBe(1);
    // The server's process ended.
    await upstream!.close();
    expect((await cli.listTools()).tools.map((t) => t.name)).toEqual(["lookup"]);
    expect(connects).toBe(2);
    // The session closed: the connection goes with the proxy.
    let shut = false;
    upstream!.onclose = () => { shut = true; };
    await closeSenderProxy(proxy);
    expect(shut).toBe(true);
    await closeSenderProxy(proxy);
    expect(connects).toBe(2);
  });
});

describe("passSender in mcpServers", () => {
  it("unset: the entry is as before; true: kept beside the server; refused where Tomo can't be the one to connect", () => {
    const parsed = inspectExternalMcpServers({
      plain: { command: "srv" },
      told: { command: "srv", passSender: true },
      remote: { url: "https://example.com/mcp", passSender: true },
      signedIn: { url: "https://example.com/mcp", oauth: { clientId: "x" }, passSender: true },
      oldStyle: { type: "sse", url: "https://example.com/sse", passSender: true },
      odd: { command: "srv", passSender: "yes" },
    }, {});
    expect(parsed.servers.plain).toEqual({ server: { command: "srv" } });
    expect(parsed.servers.told).toEqual({ server: { command: "srv" }, passSender: true });
    expect(parsed.servers.remote?.passSender).toBe(true);
    expect(Object.keys(parsed.servers).sort()).toEqual(["plain", "remote", "told"]);
    expect(Object.keys(parsed.problemByServer).sort()).toEqual(["odd", "oldStyle", "signedIn"]);
  });
});
