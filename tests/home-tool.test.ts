import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHomeTools, HOME_TOOL_REFUSAL, resolveHomeFile } from "../src/mcp/home-tools.js";
import { HomeService } from "../src/home/service.js";
import { WatchBus } from "../src/watch/bus.js";
import type { WebEvent } from "../src/web/protocol.js";
import type { RuntimeTool, RuntimeToolResult } from "../src/runtime/types.js";
import { fakeToolPorts } from "./helpers/tool-ports.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let root: string, workspace: string;
let service: HomeService | undefined;
let allowed = true;
const good = { version: 1, room: { size: [5, 3, 5], floor: "#333333", walls: "#eeeeee" }, objects: [{ id: "cube", shape: "box", at: [0, 0, 0] }] };

function tool(withService = true): RuntimeTool {
  const tools = buildHomeTools({ workspaceDir: workspace, allowed: () => allowed, service: () => withService ? service : undefined });
  return tools.find((t) => t.name === "home_check")!;
}
const text = (result: RuntimeToolResult) => result.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("\n");

beforeEach(() => {
  allowed = true;
  root = mkdtempSync(join(tmpdir(), "tomo-home-tool-"));
  workspace = join(root, "workspace");
  mkdirSync(join(workspace, "memory", "private"), { recursive: true });
  service = new HomeService({ workspaceDir: workspace, lastGoodPath: join(root, "last.json"), bus: new WatchBus(), pollMs: 60_000 });
  service.start();
});
afterEach(() => { service?.stop(); rmSync(root, { recursive: true, force: true }); });

describe("home_check", () => {
  it("is refused for a turn that is not the owner's own, before reading anything", async () => {
    allowed = false;
    const result = await tool().handler({}, {});
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(HOME_TOOL_REFUSAL);
  });

  it("checks the live scene: no problems, a floor plan, and says plainly there is no picture without a browser", async () => {
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify(good));
    service!.attachWeb({ publish: () => {}, available: () => false, mayShowTask: () => false });
    const result = await tool().handler({}, {});
    expect(result.isError).toBeUndefined();
    const out = text(result);
    expect(out).toContain("home_check: home/scene.json: no problems.");
    expect(out).toContain("Floor plan from above");
    expect(out).toContain("[A] cube: box 1×1×1 m");
    expect(out).toContain("No browser has the Home page open right now, so there is no picture");
    expect(result.content.some((c) => c.type === "image")).toBe(false);
  });

  it("with a browser open, asks for a picture and returns it as an image", async () => {
    const asks: WebEvent[] = [];
    service!.attachWeb({ publish: (e) => {
      asks.push(e);
      if (e.type === "home-look") setTimeout(() => service!.deliverSnapshot({ requestId: e.requestId, revision: service!.store.view().revision, png: PNG.toString("base64") }), 10);
    }, available: () => true, mayShowTask: () => false });
    service!.web(); // a page read GET /home just now
    const result = await tool().handler({}, {});
    expect(asks.some((e) => e.type === "home-look")).toBe(true);
    const picture = result.content.find((c) => c.type === "image");
    expect(picture).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
    expect(text(result)).toContain("Picture: below, as an open Home page drew it.");
  });

  it("reports problems, still draws the plan when the shape is readable, and says the room keeps the last good scene", async () => {
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify({ ...good, objects: [{ id: "cube", kind: "nope" }] }));
    service!.attachWeb({ publish: () => {}, available: () => false, mayShowTask: () => false });
    const out = text(await tool().handler({}, {}));
    expect(out).toContain("1 problem");
    expect(out).toContain('kind "nope" is not defined');
    expect(out).toContain("the home keeps showing the last good scene");
    expect(out).toContain("Floor plan from above");
    writeFileSync(join(workspace, "home", "scene.json"), "{");
    expect(text(await tool().handler({}, {}))).toContain("No floor plan: the file is not yet in the scene format.");
  });

  it("with the web UI up but no read of /home in the last 90 s: no home-look, no wait", async () => {
    const publish = vi.fn();
    service!.attachWeb({ publish, available: () => true, mayShowTask: () => false });
    // "No wait" is no timer: with the clock held, a wait for a picture would never end.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let out = "";
    try {
      let answered = false;
      const checking = tool().handler({}, {}).then((result) => { out = text(result); answered = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(answered).toBe(true);
      await checking;
    } finally {
      vi.useRealTimers();
    }
    expect(out).toContain("No browser has the Home page open right now");
    expect(publish.mock.calls.some(([e]) => e.type === "home-look")).toBe(false);
  });

  it("a page that is showing but does not answer in time is not reported as no browser", async () => {
    service!.attachWeb({ publish: () => {}, available: () => true, mayShowTask: () => false });
    vi.spyOn(service!, "look").mockResolvedValue({ status: "no_answer" });
    const out = text(await tool().handler({}, {}));
    expect(out).toContain("did not send a picture in time");
    expect(out).not.toContain("No browser has the Home page open");
  });

  it("checks a draft in home/ without asking for a picture", async () => {
    writeFileSync(join(workspace, "home", "draft.json"), JSON.stringify(good));
    const publish = vi.fn();
    service!.attachWeb({ publish, available: () => true, mayShowTask: () => false });
    for (const file of ["draft.json", "home/draft.json", join(workspace, "home", "draft.json")]) {
      const out = text(await tool().handler({ file }, {}));
      expect(out).toContain("home/draft.json: no problems");
      expect(out).toContain("This is a draft");
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("brief: only the problems, the warnings and whether the home shows the scene; no plan, and no browser is asked for a picture", async () => {
    const publish = vi.fn();
    service!.attachWeb({ publish, available: () => true, mayShowTask: () => false });
    service!.web();
    const write = (name: string, scene: unknown) => writeFileSync(join(workspace, "home", name), JSON.stringify(scene));
    const lean = async (args: object = {}) => { const result = await tool().handler({ brief: true, ...args }, {}); expect(result.content).toHaveLength(1); return text(result); };
    write("scene.json", good);
    expect(await lean()).toBe("home_check: home/scene.json: no problems.\n\nThe home shows this scene.");
    expect(service!.store.view().scene.objects).toHaveLength(1);
    write("draft.json", { ...good, objects: [{ shape: "box", smooth: true }] });
    const draft = await lean({ file: "draft.json" });
    expect(draft).toContain("1 warning.");
    expect(draft).toContain("- objects[0]: smooth does nothing on a box");
    expect(draft).toContain("This is a draft, so the home does not show it; copy it over home/scene.json for that.");
    write("broken.json", { ...good, objects: [{ kind: "nope" }] });
    expect(await lean({ file: "broken.json" })).toMatch(/This is a draft, so the home does not show it\.$/);
    write("scene.json", { ...good, objects: [{ kind: "nope" }] });
    const broken = await lean();
    expect(broken).toContain('kind "nope" is not defined');
    expect(broken).toContain("The home does not show this file; it keeps showing the last good scene.");
    for (const out of [draft, broken]) { expect(out).not.toContain("Floor plan"); expect(out).not.toContain("Objects ("); expect(out).not.toContain("Picture:"); }
    expect(publish.mock.calls.some(([e]) => e.type === "home-look")).toBe(false);
    expect(text(await tool(false).handler({ brief: true }, {}))).toContain("The home is not running in this daemon.");
    // false is the same as leaving it out.
    expect(text(await tool().handler({ file: "draft.json", brief: false }, {}))).toBe(text(await tool().handler({ file: "draft.json" }, {})));
  });

  it("confines the draft path to home/", async () => {
    writeFileSync(join(workspace, "memory", "private", "secret.json"), JSON.stringify({ ...good, name: "secret" }));
    symlinkSync(join(workspace, "memory", "private", "secret.json"), join(workspace, "home", "linked.json"));
    for (const file of ["../memory/private/secret.json", join(workspace, "memory", "private", "secret.json"), "/etc/passwd", "assets/x.json",
      ".last-good.json", "home/../memory/private/secret.json", "draft.txt", "a/b.json"]) {
      const result = await tool().handler({ file }, {});
      expect([file, result.isError]).toEqual([file, true]);
      expect(text(result)).not.toContain("Floor plan");
    }
    const linked = await tool().handler({ file: "linked.json" }, {});
    expect(linked.isError).toBe(true);
    expect(text(linked)).toContain("is a link");
    expect(text(linked)).not.toContain('"secret"');
    expect(resolveHomeFile(undefined, workspace)).toEqual({ name: "scene.json" });
    expect(resolveHomeFile("~/.tomo/workspace/home/v2.json", workspace)).toEqual({ name: "v2.json" });
  });

  it("counts problems and warnings, says when a draft cannot be read or is not a scene, and when the starter room stays", async () => {
    const write = (name: string, scene: unknown) => writeFileSync(join(workspace, "home", name), JSON.stringify(scene));
    const missing = await tool().handler({ file: "gone.json" }, {});
    expect([missing.isError, text(missing).startsWith("home_check: ")]).toEqual([true, true]);
    write("many.json", { ...good, objects: [{ kind: "nope" }, { kind: "nope2" }, { shape: "box", smooth: true }, { shape: "box", smooth: true }] });
    expect(text(await tool().handler({ file: "many.json", brief: true }, {})).split("\n")[0]).toBe("home_check: home/many.json: 2 problems, 3 warnings.");
    write("list.json", []);
    expect(text(await tool().handler({ file: "list.json" }, {}))).toContain("No floor plan: the file is not yet in the scene format.");
    write("scene.json", { ...good, objects: [{ kind: "nope" }] });
    expect(text(await tool().handler({ brief: true }, {}))).toMatch(/The home does not show this file; it keeps showing the starter room\.$/);
  });

  it("a picture of the last good scene, or of an earlier version, says so; and the weather outside goes with it", async () => {
    service!.attachWeb({ publish: () => {}, available: () => true, mayShowTask: () => false });
    const revision = service!.store.refresh().revision;
    vi.spyOn(service!, "look").mockResolvedValue({ status: "picture", snapshot: { revision: `${revision}-old`, png: PNG, at: 0 } });
    vi.spyOn(service!, "status").mockReturnValue({ ...service!.status(), sky: { weather: "rain", phase: "night", progress: 0.5, tempC: 4 } });
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify({ ...good, objects: [{ kind: "nope" }] }));
    const lines = text(await tool().handler({}, {})).split("\n");
    expect(lines).toContain("Picture: below, as an open Home page drew it (it may still show the previous version of the scene); because of the problems it shows the last good scene, not this file.");
    expect(lines.at(-1)).toBe("Outside the window now: rain, night, 4 °C.");
    vi.spyOn(service!, "status").mockReturnValue({ ...service!.status(), sky: { weather: "clear", phase: "day", progress: 0.5 } });
    expect(text(await tool().handler({}, {})).split("\n").at(-1)).toBe("Outside the window now: clear, day.");
  });

  it("without the home service there is still a check and a plan, and no picture", async () => {
    const out = text(await tool(false).handler({}, {}));
    expect(out).toContain("no problems");
    expect(out).toContain("The home is not running in this daemon");
  });
});

describe("home_check registration", () => {
  afterEach(() => { vi.doUnmock("../src/config.js"); vi.resetModules(); });
  it("only the owner's DM session gets the tool", async () => {
    vi.resetModules();
    vi.doMock("../src/config.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/config.js")>();
      return { ...actual, config: { ...actual.config, owner: { name: "owner", telegram: [], imessage: [] }, workspaceDir: workspace } };
    });
    const { createTomoInternalMcpServer } = await import("../src/mcp/internal-server.js");
    const ports = fakeToolPorts({ turns: { isOwnAudienceTurn: () => true, scopedCallerKey: (k: string) => k }, sessions: { getSdkSessionId: () => undefined } });
    const names = (key: string) => Object.keys((createTomoInternalMcpServer(ports, key).instance as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    expect(names("dm:owner")).toContain("home_check");
    expect(names("telegram:-100123")).not.toContain("home_check");
    expect(names("imessage:any;+;chat1")).not.toContain("home_check");
    expect(names("dm:someone-else")).not.toContain("home_check");
  });
});
