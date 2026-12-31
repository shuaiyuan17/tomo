import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatStartEvent } from "../src/agent/subsessions/prompt.js";
import { WebChannel } from "../src/channels/web.js";
import { spaceSessionKey } from "../src/sessions/keys.js";
import { MAX_SHELF_FILE_BYTES } from "../src/shelf/files.js";
import { spaceContextFor } from "../src/spaces/context.js";
import { ensureProjectFiles, PROJECT_FILES_DIR } from "../src/spaces/files.js";
import { SpaceStore } from "../src/spaces/store.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import type { WebProjectFiles } from "../src/web/project-files.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";

// A project's folder of files, <workspace>/project-files/<id>/: where its
// coordinator and tasks are told to put files, and what the project's page
// lists and opens, read-only, with the Shelf's checks. (No group reaches it:
// tests/group-sandbox.test.ts, tests/group-policies-sandbox.test.ts.)

let root: string;
let workspace: string;
let home: string;
let store: SpaceStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-project-files-"));
  workspace = join(root, "workspace");
  home = join(root, "home");
  mkdirSync(join(workspace, "memory", "private"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(workspace, "memory", "private", "secret.md"), "PRIVATE-SECRET");
  store = new SpaceStore(home);
  store.create("Launch", undefined, "", true); // c1, a project
  store.create("Rewrite"); // c2, a space that is no project
  store.create("Garden", undefined, "", true); // c3, another project
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const folder = (id: string) => join(workspace, PROJECT_FILES_DIR, id);
function put(id: string, name: string, body: string | Buffer = "x") {
  const path = join(folder(id), name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}
const page = (id: string) => webSessionId(spaceSessionKey(id));

describe("where a project and its tasks are told the folder is", () => {
  it("is in a project's prompt, made when its session is built; a space that is no project has none and none is made", () => {
    const project = spaceContextFor(store, workspace, "space:c1")!;
    expect(project.project).toBe(true);
    expect(project.staticPrompt).toContain("Files: project-files/c1/ (in the workspace, where your shell starts) is this project's folder of files, and your tasks read and write it too.");
    // What the owner should look at comes in the message, not as the name of a file to go and find.
    expect(project.staticPrompt).toContain("send the picture or recording itself in your message, each on a line of its own as MEDIA:/absolute/path");
    expect(project.staticPrompt).toContain("goes on their Shelf, the folder shelf/ in the workspace");
    expect(project.staticPrompt).toContain("[name](shelf://<path inside the shelf>)");
    expect(project.staticPrompt).toContain("[name](project://<path inside this folder>), at most one subfolder deep, a space in the path as %20");
    expect(project.staticPrompt).toContain("It is not memory");
    expect(statSync(folder("c1")).mode & 0o777).toBe(0o700);
    const space = spaceContextFor(store, workspace, "space:c2")!;
    expect(space.staticPrompt).not.toContain("project-files");
    expect(existsSync(folder("c2"))).toBe(false);
    // Another project is told its own.
    expect(spaceContextFor(store, workspace, "space:c3")!.staticPrompt).toContain("Files: project-files/c3/");
  });

  it("is left out of the prompt when the folder cannot be used: a link in its place is not followed", () => {
    mkdirSync(join(workspace, PROJECT_FILES_DIR), { recursive: true });
    symlinkSync(join(workspace, "memory", "private"), folder("c1"));
    expect(ensureProjectFiles(workspace, "c1")).toBe(false);
    expect(spaceContextFor(store, workspace, "space:c1")!.staticPrompt).not.toContain("Files: project-files");
  });

  it("makes nothing behind a link: with project-files itself a link, the place it points to gains no folder", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(workspace, PROJECT_FILES_DIR));
    expect(ensureProjectFiles(workspace, "c1")).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(spaceContextFor(store, workspace, "space:c1")!.staticPrompt).not.toContain("Files: project-files");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("is in the start message of a project's own local task, and of no other task", () => {
    const task = (over: Record<string, unknown>) => formatStartEvent({ id: "s1", title: "T", brief: "B", ...over } as never, undefined, "Launch");
    expect(task({ parentKey: "space:c1" })).toContain("The project's folder of files is project-files/c1/ in the workspace, your working directory");
    expect(task({ parentKey: "dm:alex" })).not.toContain("project-files");
    expect(task({ parentKey: "telegram:-100271" })).not.toContain("project-files");
    // A task that does not run in the workspace is not sent there.
    expect(task({ parentKey: "space:c1", backend: "managed" })).not.toContain("project-files");
  });
});

describe("the routes of a project's files", () => {
  let web: WebService;
  let channel: WebChannel;
  beforeEach(async () => {
    const assetsDir = join(root, "web-assets");
    mkdirSync(assetsDir);
    writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
    const owner = { name: "owner", telegram: ["1"], imessage: [] as string[] };
    channel = new WebChannel(owner); channel.onMessage(async () => true);
    web = await startWebService({ assetsDir, data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, workspaceDir: workspace, tomoHome: home }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
  });
  afterEach(async () => { await web?.close(); await channel?.stop(); });

  const list = (id: string, headers: Record<string, string | undefined> = {}) => web.get(`/api/v1/spaces/${page(id)}/files`, headers);
  const open = (id: string, name: string, route = "file", headers: Record<string, string | undefined> = {}) => web.get(`/api/v1/spaces/${page(id)}/files/${route}?name=${encodeURIComponent(name)}`, headers);
  const IFRAME = { "x-tomo-request": undefined, "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
  const PDF = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";

  it("lists the folder's top level and one level of folders, with where it is and how much it holds; empty before anything was made", async () => {
    expect((await list("c1")).json<WebProjectFiles>()).toEqual({ path: "project-files/c1", items: [], folders: [], bytes: 0 });
    put("c1", "plan.md", "# Plan");
    put("c1", "out/chart.html", "<title>Chart</title>");
    put("c1", "out/deep/hidden.md", "# deeper");
    put("c3", "other.md", "# Other project");
    const listed = (await list("c1")).json<WebProjectFiles>();
    expect(listed.path).toBe("project-files/c1");
    expect(listed.items).toMatchObject([{ name: "plan.md", kind: "markdown", title: "Plan", size: 6 }]);
    expect(listed.folders).toMatchObject([{ name: "out", items: [{ name: "chart.html", folder: "out", kind: "page" }] }]);
    expect(listed.bytes).toBe(6 + 20);
    expect(JSON.stringify(listed)).not.toMatch(/hidden|other\.md/);
  });

  it("is there for a project only: a space that is no project, a deleted project, an unknown page and an unreadable store are one 404", async () => {
    put("c1", "plan.md", "# Plan");
    put("c2", "stray.md", "# Stray");
    const gone = { status: 404, body: { error: "project_files_not_found" } };
    const answers = async (id: string) => { const r = await list(id); return { status: r.status, body: r.json() }; };
    expect(await answers("c2")).toEqual(gone);
    expect((await open("c2", "stray.md")).status).toBe(404);
    expect(await answers("c9")).toEqual(gone);
    expect((await list("c1")).status).toBe(200);
    store.remove("c1");
    expect(await answers("c1")).toEqual(gone);
    expect((await open("c1", "plan.md")).status).toBe(404);
    // The files of a deleted project stay where they were.
    expect(existsSync(join(folder("c1"), "plan.md"))).toBe(true);
    writeFileSync(join(home, "data", "spaces", "spaces.json"), "{ not json");
    expect(await answers("c3")).toEqual(gone);
  });

  it("needs the login and the API header, as the Shelf does", async () => {
    expect((await list("c1", { cookie: undefined })).status).toBe(401);
    expect((await list("c1", { "x-tomo-request": undefined })).status).toBe(403);
    put("c1", "plan.md", "# Plan");
    expect((await open("c1", "plan.md", "file", { cookie: undefined })).status).toBe(401);
    expect((await open("c1", "plan.md", "file", { "x-tomo-request": undefined })).status).toBe(403);
  });

  it("serves a file as the Shelf serves its own: a sandboxed download, a sandboxed page with no network to the page's iframe, a real PDF, a video", async () => {
    put("c1", "plan.md", "# Plan");
    put("c1", "out/chart.html", "<title>Chart</title><script>1</script>");
    put("c1", "paper.pdf", PDF);
    put("c1", "fake.pdf", "<script>1</script>");
    put("c1", "clip.mp4", "VIDEO-BYTES");
    const file = await open("c1", "plan.md");
    expect(file.text).toBe("# Plan");
    expect(file.headers["content-type"]).toBe("application/octet-stream");
    expect(file.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    const chart = await open("c1", "out/chart.html", "file", IFRAME);
    expect(chart.status).toBe(200);
    expect(chart.headers["content-type"]).toBe("text/html; charset=utf-8");
    const csp = String(chart.headers["content-security-policy"]);
    expect(csp).toContain("sandbox allow-scripts allow-forms allow-modals; default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain("allow-same-origin");
    // Framed only same-origin, and only an .html file.
    expect((await open("c1", "out/chart.html", "file", { ...IFRAME, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await open("c1", "plan.md", "file", IFRAME)).status).toBe(404);
    const pdf = await open("c1", "paper.pdf", "pdf", IFRAME);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((await open("c1", "paper.pdf", "pdf")).status).toBe(204);
    expect((await open("c1", "fake.pdf", "pdf", IFRAME)).status).toBe(404);
    const video = await open("c1", "clip.mp4", "video", { "x-tomo-request": undefined, "sec-fetch-site": "same-origin", "sec-fetch-dest": "video", "sec-fetch-mode": "no-cors" });
    expect(video.status).toBe(200);
    expect(video.headers["content-type"]).toBe("video/mp4");
    expect((await open("c1", "plan.md", "video")).status).toBe(404);
  });

  it("serves nothing outside the project's own folder: another project's file, the Shelf's, traversal, links, hard links and oversized files are one 404", async () => {
    put("c1", "plan.md", "# Plan");
    put("c3", "other.md", "# Other project");
    mkdirSync(join(workspace, "shelf"), { recursive: true });
    writeFileSync(join(workspace, "shelf", "mine.md"), "# Shelf");
    symlinkSync(join(workspace, "memory", "private", "secret.md"), join(folder("c1"), "link.md"));
    symlinkSync(join(workspace, "memory", "private"), join(folder("c1"), "linked"));
    linkSync(join(workspace, "memory", "private", "secret.md"), join(folder("c1"), "hard.md"));
    truncateSync(put("c1", "huge.bin"), MAX_SHELF_FILE_BYTES + 1);
    for (const name of ["other.md", "mine.md", "../c3/other.md", "..%2Fc3%2Fother.md", "../../shelf/mine.md", "../../memory/private/secret.md", "/etc/hosts", "link.md", "linked/secret.md", "hard.md", "huge.bin", "out", ""]) {
      const answer = await open("c1", name);
      expect(answer.status, name).toBe(404);
      expect(answer.text, name).not.toContain("SECRET");
    }
    // And the Shelf's own route does not reach into a project's folder.
    expect((await web.get(`/api/v1/shelf/file?name=${encodeURIComponent("../project-files/c1/plan.md")}`)).status).toBe(404);
    expect((await open("c1", "plan.md")).status).toBe(200);
    const listed = JSON.stringify((await list("c1")).json());
    expect(listed).not.toMatch(/link\.md|linked|hard\.md|huge\.bin/);
  });

  it("answers a folder that is there but cannot be read, or is a link, with an error and never an empty list", async () => {
    mkdirSync(join(workspace, PROJECT_FILES_DIR), { recursive: true });
    symlinkSync(join(workspace, "memory", "private"), folder("c1"));
    const linked = await list("c1");
    expect(linked.status).toBe(503);
    expect(linked.json()).toEqual({ error: "project_files_unreadable" });
    expect((await open("c1", "secret.md")).status).toBe(404);
    put("c3", "plan.md", "# Plan");
    chmodSync(folder("c3"), 0o000);
    try { expect((await list("c3")).status).toBe(503); } finally { chmodSync(folder("c3"), 0o700); }
  });

  it("has no route that changes the folder", async () => {
    put("c1", "plan.md", "# Plan");
    for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
      for (const path of [`/api/v1/spaces/${page("c1")}/files`, `/api/v1/spaces/${page("c1")}/files/file?name=plan.md`]) {
        const answer = await web.send(method, path, { name: "plan.md", confirm: true });
        expect([404, 405], `${method} ${path}`).toContain(answer.status);
      }
    }
    expect(existsSync(join(folder("c1"), "plan.md"))).toBe(true);
  });
});
