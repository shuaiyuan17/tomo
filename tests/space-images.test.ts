import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, agentEnv, agentInternals, drainQueue, installAgentTestHooks, mockConfig, mockSdk, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { ONE_PIXEL_PNG } from "./helpers/png.js";
import { startWebService, type WebService } from "./helpers/web-http.js";
import { WebChannel } from "../src/channels/web.js";
import { SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";
import { spacesDir } from "../src/spaces/store.js";
import { watchBus } from "../src/watch/bus.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import { WebError, type WebCatalog } from "../src/web/protocol.js";
import { WebRequestJournal } from "../src/web/request-journal.js";
import { MAX_UPLOAD_BYTES, stageUpload } from "../src/web/uploads.js";

// Pictures in a space that is no project: the model is shown each one, nothing else is taken, and only that space's page has them.

installAgentTestHooks();
const SPACE = "space:c1", OTHER = "space:c2", PROJECT = "space:c3";
const spaceId = webSessionId(SPACE), otherId = webSessionId(OTHER), projectId = webSessionId(PROJECT);
const PDF = Buffer.from("%PDF-1.7\n%fake\n");
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(32)]);

let agent: Agent;
let web: WebChannel;
let uploads: string;

async function start(uploadOver: Partial<{ workspaceDir: string | undefined; fileDir: string | undefined }> = {}) {
  agent = new Agent();
  web = new WebChannel(mockConfig.owner, undefined, {
    spaces: agent.webSpaces(),
    journal: new WebRequestJournal(join(agentEnv.tmpDir, "requests.jsonl")),
    uploads: { dir: uploads, workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir, ...uploadOver },
  });
  agent.addChannel(new MockChannel("telegram")); agent.addChannel(web);
  await agent.start();
}
beforeEach(async () => {
  watchBus.reset();
  rmSync(spacesDir(mockConfig.tomoHome), { recursive: true, force: true });
  resetConfig({ inbox: true, tomoHome: mockConfig.tomoHome, identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }] } as never);
  uploads = join(agentEnv.tmpDir, `uploads-${randomUUID()}`);
  await start();
  web.createSpace("Rewrite"); web.createSpace("Other"); web.createSpace("Launch", undefined, true);
  mockSdk.responseFn = () => ["ok"];
});
afterEach(async () => { await agent.stop(); });

const store = () => new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
const data = () => new WebData({ ...mockConfig, owner: mockConfig.owner });
const picture = () => stageUpload(uploads, ONE_PIXEL_PNG, Date.now(), true).uploadId;
/** Staged as the server does with files on: by its bytes. */
const file = (bytes = PDF) => stageUpload(uploads, bytes, Date.now(), true).uploadId;
const receive = (targetId: string, more: Record<string, unknown>, text = "look") => web.receive({ requestId: randomUUID(), text, targetId, ...more });
const say = async (targetId: string, more: Record<string, unknown>, text?: string) => { await receive(targetId, more, text); await drainQueue(agent); };
const refusal = async (work: Promise<unknown>) => work.then(() => "ok", (err: unknown) => err instanceof WebError ? `${err.status} ${err.code}` : String(err));
const pathIn = (content: string) => /saved to: (\S+?)\]/.exec(content)![1]!;
const imagesShown = () => mockSdk.userContents.flat().filter((block) => block.type === "image");
const filed = () => { const dir = join(mockConfig.workspaceDir, "memory"); return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /_web_space_c1_/.test(f)) : []; };

describe("a picture sent to a space", () => {
  it("is shown to the model as a picture, and gives the space no tool it did not have", async () => {
    await say(spaceId, { images: [picture()] });
    expect(imagesShown()).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: ONE_PIXEL_PNG.toString("base64") } }]);
    const options = mockSdk.optionsBySession.find((o) => o.sessionKey === SPACE)!.options;
    expect(options).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [], permissionMode: "dontAsk" });
    expect(options.allowedTools).toEqual(SPACE_MEMORY_TOOL_NAMES.map((name) => `mcp__tomo-internal__${name}`));
  });

  it("is filed under that space and shown on its page alone, until the space is deleted", async () => {
    await say(spaceId, { images: [picture()] });
    const path = pathIn(store().get(SPACE).messages[0]!.content);
    expect(basename(path)).toMatch(/^\d{6}_web_space_c1_/);
    // The same marker typed elsewhere names nothing.
    for (const id of [otherId, projectId, web.ownerId!]) await say(id, {}, `[Sent an image, saved to: ${path}] look`);

    const pages = data();
    for (const id of [spaceId, otherId, projectId, web.ownerId!]) await pages.history(id);
    await expect(pages.mediaFile(spaceId, path)).resolves.toMatchObject({ type: "image/png" });
    for (const id of [otherId, projectId, web.ownerId!]) await expect(pages.mediaFile(id, path)).rejects.toMatchObject({ code: "media_not_found" });

    web.deleteSpace(spaceId);
    const after = data();
    await expect(after.history(spaceId)).rejects.toMatchObject({ code: "session_not_found" });
    await expect(after.mediaFile(spaceId, path)).rejects.toBeInstanceOf(WebError);
    // As a project's: off every page, its files left where they are.
    expect(existsSync(path)).toBe(true);
  });

  it("cut off by a restart is not run again by itself, and goes once, with its picture, when the owner sends it again", async () => {
    // It waits behind the running turn, so no record of the conversation holds it when Tomo dies.
    mockConfig.steering = false;
    mockSdk.responseFn = () => new Promise<never>(() => {});
    await receive(spaceId, {}, "slow");
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === SPACE)).toBe(true));
    await receive(spaceId, { images: [picture()] }, "and this");
    agentInternals(agent).inboundQueue.batcher.drainForShutdown();
    agentInternals(agent).inboxCustody.inbox?.close();

    mockSdk.responseFn = () => ["ok"];
    await start(); await drainQueue(agent);
    expect(imagesShown()).toEqual([]);
    const cut = web.snapshot().requests.find((r) => r.text === "and this")!;
    expect(cut).toMatchObject({ state: "interrupted", sessionId: spaceId, images: [expect.stringContaining("_web_space_c1_")] });
    // The page reads it back before any history names it, in this space alone.
    const pages = data();
    const { bytes } = await pages.mediaFile(spaceId, cut.images![0]!);
    for (const id of [otherId, projectId, web.ownerId!]) await expect(pages.mediaFile(id, cut.images![0]!)).rejects.toMatchObject({ code: "media_not_found" });

    await say(spaceId, { images: [stageUpload(uploads, bytes, Date.now(), true).uploadId] }, "and this");
    expect(imagesShown()).toHaveLength(1);
    expect((await pages.history(spaceId)).messages.filter((m) => m.content.includes("[Sent an image"))).toHaveLength(1);
  });
});

describe("anything else sent to a space", () => {
  /** Refused with nothing filed and nothing run, and every upload still there to send. */
  const refusedWhole = async (more: { images?: string[]; files?: Array<{ id: string; name: string; type: string }> }, code: string) => {
    expect(await refusal(receive(spaceId, more))).toBe(code);
    expect(filed()).toEqual([]);
    expect(mockSdk.promptsBySession.filter((p) => p.sessionKey === SPACE)).toEqual([]);
    const staged = readdirSync(uploads);
    for (const id of [...more.images ?? [], ...(more.files ?? []).map((f) => f.id)]) expect(staged.some((name) => name.startsWith(`${id}.`) && !name.includes(".claim-"))).toBe(true);
  };

  it("a file is refused, whatever the client calls it", async () => {
    await refusedWhole({ files: [{ id: file(), name: "notes.pdf", type: "application/pdf" }] }, "400 space_attachments");
    await refusedWhole({ files: [{ id: file(), name: "cat.png", type: "image/png" }] }, "400 space_attachments");
    await refusedWhole({ images: [file()] }, "400 space_attachments");
  });

  it("a picture and a file in one message are both refused", async () => {
    await refusedWhole({ images: [picture()], files: [{ id: file(), name: "notes.pdf", type: "application/pdf" }] }, "400 space_attachments");
    await refusedWhole({ images: [picture(), file()] }, "400 space_attachments");
    // The picture alone then goes.
    const kept = picture();
    await refusedWhole({ images: [kept, file()] }, "400 space_attachments");
    await say(spaceId, { images: [kept] });
    expect(imagesShown()).toHaveLength(1);
  });

  it("a picture the model could only be given as a path is refused with the reason", async () => {
    // Over the size the model is shown, the server stages a picture as a file.
    const big = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(MAX_UPLOAD_BYTES)]);
    const id = file();
    writeFileSync(join(uploads, `${id}.bin`), big);
    await refusedWhole({ images: [id] }, "413 too_large");
    // A HEIC that could not be converted.
    const heic = picture();
    renameSync(join(uploads, `${heic}.png`), join(uploads, `${heic}.heic`));
    writeFileSync(join(uploads, `${heic}.heic`), HEIC);
    await refusedWhole({ images: [heic] }, "415 not_image");
  });

  it("a project still takes both", async () => {
    await say(projectId, { images: [picture()], files: [{ id: file(), name: "notes.pdf", type: "application/pdf" }] });
    expect(store().get(PROJECT).messages[0]!.content).toMatch(/\[Sent an image, .*notes\.pdf/);
  });

  it("with images off in the config, a picture is refused as anywhere", async () => {
    await agent.stop();
    await start({ workspaceDir: undefined });
    await refusedWhole({ images: [picture()] }, "409 uploads_disabled");
  });
});

describe("over HTTP", () => {
  let service: WebService;
  const serve = async (uploadKinds = { images: true, files: true }) => {
    const assetsDir = join(agentEnv.tmpDir, "assets");
    service = await startWebService({ data: data(), assetsDir, uploadsDir: uploads, uploadKinds,
      rpc: async (input) => input.method === "epoch" ? web.events.epoch : { snapshot: web.snapshot(), replay: null } });
  };
  afterEach(async () => { await service?.close(); });
  const upload = async (targetId: string, body: Buffer) => {
    const response = await service.call(`/api/v1/uploads?targetId=${targetId}`, { method: "POST", body, headers: { ...service.mutationHeaders(), "content-type": "application/octet-stream" } });
    const answer = response.json<{ error?: string; kind?: string }>();
    return `${response.status} ${answer.error ?? answer.kind}`;
  };

  it("an upload for a space is a picture by its bytes or is refused at once; a project's and the owner's are as they were", async () => {
    await serve();
    expect(await upload(spaceId, ONE_PIXEL_PNG)).toBe("201 image");
    expect(await upload(spaceId, PDF)).toBe("415 not_image");
    expect(await upload(spaceId, Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(MAX_UPLOAD_BYTES)]))).toBe("413 too_large");
    expect(await upload(spaceId, HEIC)).toBe("415 not_image");
    expect(readdirSync(uploads)).toHaveLength(1);
    for (const id of [projectId, web.ownerId!]) {
      expect(await upload(id, ONE_PIXEL_PNG)).toBe("201 image");
      expect(await upload(id, PDF)).toBe("201 file");
    }
    expect(await upload(webSessionId("space:c9"), ONE_PIXEL_PNG)).toBe("403 owner_dm_only");
  });

  it("each conversation says what it takes, with the config's switches counted in", async () => {
    const taken = async (kinds: { images: boolean; files: boolean }) => {
      await serve(kinds);
      const listed = (await service.get("/api/v1/sessions")).json<WebCatalog>().sessions;
      expect(service.boot.sessions).toEqual(listed);
      await service.close();
      return Object.fromEntries([["dm", web.ownerId!], ["space", spaceId], ["project", projectId]].map(([name, id]) => [name, listed.find((s) => s.id === id)?.attachments]));
    };
    expect(await taken({ images: true, files: true })).toEqual({ dm: "all", space: "images", project: "all" });
    expect(await taken({ images: true, files: false })).toEqual({ dm: "images", space: "images", project: "images" });
    expect(await taken({ images: false, files: true })).toEqual({ dm: "all", space: "none", project: "all" });
    expect(await taken({ images: false, files: false })).toEqual({ dm: "none", space: "none", project: "none" });
  });
});
