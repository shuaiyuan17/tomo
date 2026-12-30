// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebProjectFiles, WebSession, WebShelfItem } from "../src/web/protocol.js";
import { PROJECT_FILES_LARGE_BYTES, ProjectFiles } from "../web/src/project-files.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The Files panel of a project: what its folder holds, each file opened from
// the project's own routes. It has nothing that changes the folder.

const ID = "p".repeat(43);
const SPACE = { id: ID, title: "Launch", kind: "space", writable: true, project: true } as unknown as WebSession;
const item = (name: string, kind: WebShelfItem["kind"], folder?: string, size = 10): WebShelfItem =>
  ({ name, kind, title: name, size, updatedAt: 1, ...(folder ? { folder } : {}) });

let root: Root;
let host: HTMLElement;
let fetched: string[];
let answer: () => Response;
beforeEach(() => {
  fetched = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    if (url === `/api/v1/spaces/${ID}/files`) return answer();
    if (url.startsWith(`/api/v1/spaces/${ID}/files/file?name=`)) return new Response("# Plan\nbody");
    return new Response(null, { status: 404 });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function show(listing: WebProjectFiles | number, onDone = () => {}): Promise<void> {
  answer = () => (typeof listing === "number" ? Response.json({ error: "project_files_unreadable" }, { status: listing }) : Response.json(listing));
  // A panel opened anew each time: it reads the folder when it opens.
  act(() => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(createElement(ProjectFiles, { space: SPACE, onDone })); });
  await vi.waitFor(() => expect(host.textContent).not.toContain("Reading the folder"), { timeout: 5000 });
}
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-project-file]")].map((r) => r.dataset.projectFile);
const text = () => host.textContent ?? "";

describe("a project's Files panel", () => {
  it("lists the top level, then each folder under its name, with where the folder is and how much it holds", async () => {
    await show({ path: "project-files/c1", items: [item("plan.md", "markdown")], folders: [
      { name: "out", count: 2, items: [item("chart.html", "page", "out"), item("data.csv", "spreadsheet", "out")] },
      { name: "empty", count: 0, items: [] }], bytes: 2048 });
    expect(rows()).toEqual(["plan.md", "out/chart.html", "out/data.csv"]);
    expect([...host.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["out"]);
    expect(text()).toContain("project-files/c1/ in the workspace · 2.0 KB");
    expect(text()).not.toContain("That is a lot");
    // To look at only: every button opens, downloads or closes.
    expect([...host.querySelectorAll("button")].every((b) => /^(Preview|Download|Close)/.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))).toBe(true);
  });

  it("opens a file from the project's own route, by its path in the folder", async () => {
    await show({ path: "project-files/c1", items: [], folders: [{ name: "out", count: 1, items: [item("notes 1.md", "markdown", "out")] }], bytes: 10 });
    await act(async () => { host.querySelector<HTMLElement>('[data-project-file="out/notes 1.md"] button')!.click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(fetched).toContain(`/api/v1/spaces/${ID}/files/file?name=out%2Fnotes%201.md`);
    expect(fetched.some((url) => url.startsWith("/api/v1/shelf"))).toBe(false);
    expect(document.querySelector("[data-file-preview]")?.textContent).toContain("Plan");
  });

  it("says so when there is nothing yet, when the folder cannot be read, when the list was cut, and when it holds a lot", async () => {
    await show({ path: "project-files/c1", items: [], folders: [], bytes: 0 });
    expect(text()).toContain("Nothing here yet.");
    expect(rows()).toEqual([]);
    await show(503);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't read the folder. Try again.");
    expect(text()).not.toContain("Nothing here yet.");
    await show({ path: "project-files/c1", items: [item("big.bin", "file", undefined, PROJECT_FILES_LARGE_BYTES)], folders: [], truncated: true, bytes: PROJECT_FILES_LARGE_BYTES });
    expect(text()).toContain("There is more in the folder than is listed here.");
    expect(text()).toContain("That is a lot: ask the project to clear out what it no longer needs.");
  });

  it("closes with its button", async () => {
    const done = vi.fn();
    await show({ path: "project-files/c1", items: [], folders: [], bytes: 0 }, done);
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Close")!.click());
    expect(done).toHaveBeenCalledTimes(1);
  });
});
