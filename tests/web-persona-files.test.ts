import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HttpDependencies } from "../src/web/http.js";
import type { WebData } from "../src/web/data.js";
import type { WebPersonaFile, WebPersonaList } from "../src/web/protocol.js";
import { PERSONA_MAX_BYTES, PersonaFiles, personaRev } from "../src/web/persona-files.js";
import { startWebService, type WebService } from "./helpers/web-http.js";

/** The Memory page's Core self section: the workspace's persona files, read and saved by the web process. */

let root: string;
let workspace: string;
let persona: PersonaFiles;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-web-persona-")));
  workspace = join(root, "workspace");
  mkdirSync(join(workspace, "memory"), { recursive: true });
  persona = new PersonaFiles(workspace);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const rev = (text: string) => personaRev(Buffer.from(text));
const byName = (list: WebPersonaList) => Object.fromEntries(list.files.map((f) => [f.name, f]));

describe("reading", () => {
  it("lists exactly the four persona files at the workspace root, in order, with content and version", () => {
    writeFileSync(join(workspace, "SOUL.md"), "# Soul\nwarm");
    writeFileSync(join(workspace, "IDENTITY.md"), "Name: Tomo");
    // Neighbours that are not persona files, and a persona name under memory/, are never listed.
    writeFileSync(join(workspace, "CLAUDE.md"), "not persona");
    writeFileSync(join(workspace, "memory", "AGENT.md"), "wrong folder");
    const list = persona.list();
    expect(list.files.map((f) => f.name)).toEqual(["SOUL.md", "AGENT.md", "IDENTITY.md", "CONTINUITY.md"]);
    const files = byName(list);
    expect(files["SOUL.md"]).toMatchObject({ content: "# Soul\nwarm", rev: rev("# Soul\nwarm") });
    expect(files["IDENTITY.md"]!.content).toBe("Name: Tomo");
    expect(files["AGENT.md"]).toEqual({ name: "AGENT.md", missing: true });
    expect(files["CONTINUITY.md"]).toEqual({ name: "CONTINUITY.md", missing: true });
  });

  it("never reads through a link, and says when a file is too large to edit here", () => {
    writeFileSync(join(root, "elsewhere.md"), "outside the workspace");
    symlinkSync(join(root, "elsewhere.md"), join(workspace, "SOUL.md"));
    writeFileSync(join(workspace, "AGENT.md"), "x".repeat(PERSONA_MAX_BYTES + 1));
    const files = byName(persona.list());
    expect(files["SOUL.md"]).toEqual({ name: "SOUL.md", unreadable: true });
    expect(files["AGENT.md"]).toMatchObject({ name: "AGENT.md", tooLarge: true });
    expect(files["AGENT.md"]!.content).toBeUndefined();
  });
});

describe("writing", () => {
  it("replaces the file at the workspace root, keeps its mode, and returns the new version", () => {
    writeFileSync(join(workspace, "SOUL.md"), "old");
    chmodSync(join(workspace, "SOUL.md"), 0o600);
    const saved = persona.write("SOUL.md", "new soul\n", rev("old"));
    expect(readFileSync(join(workspace, "SOUL.md"), "utf8")).toBe("new soul\n");
    expect(statSync(join(workspace, "SOUL.md")).mode & 0o777).toBe(0o600);
    expect(saved).toMatchObject({ name: "SOUL.md", content: "new soul\n", rev: rev("new soul\n") });
    // Nothing left beside it, and nothing written under memory/.
    expect(readdirSync(workspace).sort()).toEqual(["SOUL.md", "memory"]);
    expect(readdirSync(join(workspace, "memory"))).toEqual([]);
  });

  it("creates a missing file only while it is still missing", () => {
    expect(persona.write("CONTINUITY.md", "free time", null).content).toBe("free time");
    expect(readFileSync(join(workspace, "CONTINUITY.md"), "utf8")).toBe("free time");
    expect(() => persona.write("CONTINUITY.md", "again", null)).toThrow("persona_changed");
  });

  it("refuses to overwrite a file that changed since the page loaded it", () => {
    writeFileSync(join(workspace, "AGENT.md"), "v1");
    writeFileSync(join(workspace, "AGENT.md"), "v2 (the agent's edit)");
    expect(() => persona.write("AGENT.md", "page draft", rev("v1"))).toThrow("persona_changed");
    expect(readFileSync(join(workspace, "AGENT.md"), "utf8")).toBe("v2 (the agent's edit)");
  });

  it("refuses any other name, a link, and a file over the cap", () => {
    for (const name of ["MEMORY.md", "CLAUDE.md", "soul.md", "../SOUL.md", "memory/SOUL.md"]) expect(() => persona.write(name, "x", null)).toThrow("persona_not_found");
    expect(readdirSync(workspace)).toEqual(["memory"]);
    writeFileSync(join(root, "elsewhere.md"), "outside");
    symlinkSync(join(root, "elsewhere.md"), join(workspace, "SOUL.md"));
    expect(() => persona.write("SOUL.md", "x", rev("outside"))).toThrow("persona_unreadable");
    expect(readFileSync(join(root, "elsewhere.md"), "utf8")).toBe("outside");
    expect(() => persona.write("IDENTITY.md", "x".repeat(PERSONA_MAX_BYTES + 1), null)).toThrow("persona_too_large");
  });
});

describe("over HTTP", () => {
  const EPOCH = randomUUID();
  let web: WebService;
  let ownerId: string | null;
  beforeEach(async () => {
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets", "index.html"), "<!doctype html>");
    ownerId = "o".repeat(43);
    const rpc: HttpDependencies["rpc"] = async (input) => {
      if (input.method === "epoch") return EPOCH;
      if (input.method === "snapshot") return { snapshot: { epoch: EPOCH }, replay: null };
      throw new Error(`unexpected rpc ${input.method}`);
    };
    const data = {
      catalog: () => ({ sessions: [], ownerId, setupRequired: ownerId ? false : "owner" }),
      agentName: () => "Tomo", locale: () => undefined, shelfDeletable: () => true, todosWritable: () => true, persona,
    } as unknown as WebData;
    web = await startWebService({ data, rpc, assetsDir: join(root, "assets") });
  });
  afterEach(async () => { await web.close(); });

  it("lists the files, and a save lands at the workspace root", async () => {
    writeFileSync(join(workspace, "IDENTITY.md"), "Name: Tomo");
    const listed = await web.get("/api/v1/persona");
    expect(listed.status).toBe(200);
    expect(byName(listed.json<WebPersonaList>())["IDENTITY.md"]!.content).toBe("Name: Tomo");
    const saved = await web.send("PUT", "/api/v1/persona/IDENTITY.md", { content: "Name: Momo", rev: rev("Name: Tomo"), confirm: true });
    expect(saved.status).toBe(200);
    expect(saved.json<WebPersonaFile>().rev).toBe(rev("Name: Momo"));
    expect(readFileSync(join(workspace, "IDENTITY.md"), "utf8")).toBe("Name: Momo");
  });

  it("is refused without an owner, without CSRF, for another name, and on a stale version", async () => {
    writeFileSync(join(workspace, "SOUL.md"), "soul");
    const body = { content: "changed", rev: rev("soul"), confirm: true };
    ownerId = null;
    expect((await web.send("PUT", "/api/v1/persona/SOUL.md", body)).status).toBe(409);
    ownerId = "o".repeat(43);
    expect((await web.send("PUT", "/api/v1/persona/SOUL.md", body, { "x-tomo-csrf": "x" })).status).toBe(403);
    expect((await web.send("PUT", "/api/v1/persona/MEMORY.md", body)).json().error).toBe("persona_not_found");
    expect((await web.send("PUT", "/api/v1/persona/SOUL.md", { ...body, confirm: false })).json().error).toBe("invalid_persona_write");
    expect((await web.send("PUT", "/api/v1/persona/SOUL.md", { ...body, rev: rev("older") })).json().error).toBe("persona_changed");
    expect(readFileSync(join(workspace, "SOUL.md"), "utf8")).toBe("soul");
  });
});
