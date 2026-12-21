import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
// The race itself is shelf-trash.test.ts's; here only what the route makes of its answer.
vi.mock("../src/shelf/trash.js", async (actual) => ({
  ...await actual<typeof import("../src/shelf/trash.js")>(),
  trashShelfFile: () => answer,
  purgeShelfTrash: () => ({ removed: 0, kept: ["1600000000000-0123456789abcdef"] }),
}));
let answer: { refused: "suspect" | "unverified"; id: string } = { refused: "suspect", id: "1700000000000-0123456789abcdef.suspect" };

import { log } from "../src/logger.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";

let root: string;
let web: WebService;
let channel: WebChannel;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-shelf-quarantine-"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "shelf"), { recursive: true });
  const assetsDir = join(root, "web-assets");
  mkdirSync(assetsDir);
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
  const owner = { name: "owner", telegram: ["1"], imessage: [] as string[] };
  channel = new WebChannel(owner); channel.onMessage(async () => true);
  web = await startWebService({ assetsDir, data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, workspaceDir: workspace }),
    subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
});
afterEach(async () => { await web?.close(); await channel?.stop(); rmSync(root, { recursive: true, force: true }); });

it("a delete that moved something else into the trash answers 409 shelf_file_quarantined with where it is, and logs a warning with the id", async () => {
  answer = { refused: "suspect", id: "1700000000000-0123456789abcdef.suspect" };
  const response = await web.send("DELETE", "/api/v1/shelf/file", { name: "a.md", updatedAt: 1, confirm: true });
  expect(response.status).toBe(409);
  expect(response.json()).toEqual({ error: "shelf_file_quarantined", trashId: "1700000000000-0123456789abcdef.suspect", trashPath: "shelf/.trash/1700000000000-0123456789abcdef.suspect", reason: "suspect" });
  expect(vi.mocked(log.warn)).toHaveBeenCalledWith({ trashId: "1700000000000-0123456789abcdef.suspect", reason: "suspect" }, expect.stringContaining("suspect"));
});

it("a delete that moved the file but could not mark it safe to undo answers the same 409 with reason unverified, not a trashed id to undo", async () => {
  answer = { refused: "unverified", id: "1700000000000-0123456789abcdef" };
  const response = await web.send("DELETE", "/api/v1/shelf/file", { name: "a.md", updatedAt: 1, confirm: true });
  expect(response.status).toBe(409);
  expect(response.json()).toEqual({ error: "shelf_file_quarantined", trashId: "1700000000000-0123456789abcdef", trashPath: "shelf/.trash/1700000000000-0123456789abcdef", reason: "unverified" });
  expect(vi.mocked(log.warn)).toHaveBeenCalledWith({ trashId: "1700000000000-0123456789abcdef", reason: "unverified" }, expect.any(String));
});

it("an expired trash entry the purge left whole is logged with its id", async () => {
  const response = await web.get("/api/v1/shelf");
  expect(response.status).toBe(200);
  expect(vi.mocked(log.warn)).toHaveBeenCalledWith({ trashIds: ["1600000000000-0123456789abcdef"] }, expect.any(String));
});
