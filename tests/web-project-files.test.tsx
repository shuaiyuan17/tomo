// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebSession, WebShelfItem } from "../src/web/protocol.js";
import type { WebProjectFiles } from "../src/web/project-files.js";
import { PROJECT_FILES_LARGE_BYTES, ProjectFilesPage } from "../web/src/project-files.js";
import { STUDY_PAGES, studyPagesShown } from "../web/src/study-data.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The Study's Project files page: each project's folder under its name, each
// file opened from the project's own routes. It has nothing that changes a folder.

const ID = "p".repeat(43);
const OTHER = "q".repeat(43);
const project = (id: string, title: string) => ({ id, title, kind: "space", writable: true, project: true }) as unknown as WebSession;
const LAUNCH = project(ID, "Launch");
const item = (name: string, kind: WebShelfItem["kind"], folder?: string, size = 10): WebShelfItem =>
  ({ name, kind, title: name, size, updatedAt: 1, ...(folder ? { folder } : {}) });
const EMPTY: WebProjectFiles = { path: "project-files/c2", items: [], folders: [], bytes: 0 };

let root: Root;
let host: HTMLElement;
let fetched: string[];
let answers: Record<string, WebProjectFiles | number>;
beforeEach(() => {
  fetched = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    const listing = /^\/api\/v1\/spaces\/(.{43})\/files$/.exec(url)?.[1];
    if (listing) {
      const answer = answers[listing] ?? 404;
      return typeof answer === "number" ? Response.json({ error: answer === 404 ? "project_files_not_found" : "project_files_unreadable" }, { status: answer }) : Response.json(answer);
    }
    if (url.startsWith(`/api/v1/spaces/${ID}/files/file?name=`)) return new Response("# Plan\nbody");
    return new Response(null, { status: 404 });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function show(listings: Record<string, WebProjectFiles | number>, projects: WebSession[] = [LAUNCH]): Promise<void> {
  answers = listings;
  // A page opened anew each time: it reads the folders when it opens.
  act(() => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(createElement(ProjectFilesPage, { projects, reload: 0 })); });
  await vi.waitFor(() => expect(host.querySelector("[data-testid=project-files] > [hidden]")).toBeNull(), { timeout: 5000 });
}
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-project-file]")].map((r) => r.dataset.projectFile);
const names = () => [...host.querySelectorAll("h2")].map((h) => h.textContent);
const text = () => host.textContent ?? "";

describe("the Study's Project files page", () => {
  it("lists each project under its name: the top level, then each folder, with where the folder is and how much it holds", async () => {
    await show({
      [ID]: { path: "project-files/c1", items: [item("plan.md", "markdown")], folders: [
        { name: "out", count: 2, items: [item("chart.html", "page", "out"), item("data.csv", "spreadsheet", "out")] },
        { name: "empty", count: 0, items: [] }], bytes: 2048 },
      [OTHER]: { path: "project-files/c3", items: [item("notes.md", "markdown")], folders: [], bytes: 10 },
    }, [LAUNCH, project(OTHER, "Garden")]);
    expect(names()).toEqual(["Launch", "Garden"]);
    expect(rows()).toEqual(["plan.md", "out/chart.html", "out/data.csv", "notes.md"]);
    expect([...host.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["out"]);
    expect(host.querySelector(`[data-project-files="${ID}"]`)?.textContent).toContain("project-files/c1/ · 2.0 KB");
    expect(text()).not.toContain("That is a lot");
    expect(text()).not.toContain("No project has files yet.");
    // To look at only: every button opens or downloads.
    expect([...host.querySelectorAll("button")].every((b) => /^(Preview|Download)/.test(b.getAttribute("aria-label") ?? ""))).toBe(true);
  });

  it("opens a file from its project's own route, by its path in the folder", async () => {
    await show({ [ID]: { path: "project-files/c1", items: [], folders: [{ name: "out", count: 1, items: [item("notes 1.md", "markdown", "out")] }], bytes: 10 } });
    await act(async () => { host.querySelector<HTMLElement>('[data-project-file="out/notes 1.md"] button')!.click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(fetched).toContain(`/api/v1/spaces/${ID}/files/file?name=out%2Fnotes%201.md`);
    expect(fetched.some((url) => url.startsWith("/api/v1/shelf"))).toBe(false);
    expect(document.querySelector("[data-file-preview]")?.textContent).toContain("Plan");
  });

  it("leaves out a project with no file, and one deleted meanwhile; one sentence when no project has any", async () => {
    await show({ [ID]: { path: "project-files/c1", items: [item("plan.md", "markdown")], folders: [], bytes: 10 }, [OTHER]: EMPTY }, [LAUNCH, project(OTHER, "Garden"), project("r".repeat(43), "Gone")]);
    expect(names()).toEqual(["Launch"]);
    expect(text()).not.toContain("No project has files yet.");
    await show({ [ID]: { ...EMPTY, folders: [{ name: "out", count: 0, items: [] }] }, [OTHER]: EMPTY }, [LAUNCH, project(OTHER, "Garden")]);
    expect(names()).toEqual([]);
    expect(rows()).toEqual([]);
    expect(text()).toBe("No project has files yet.");
    await show({}, []);
    expect(text()).toBe("No project has files yet.");
  });

  it("says so under the project's name when its folder cannot be read, when its list was cut, and when it holds a lot", async () => {
    await show({ [ID]: 503, [OTHER]: EMPTY }, [LAUNCH, project(OTHER, "Garden")]);
    expect(names()).toEqual(["Launch"]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't read this project's folder.");
    expect(text()).not.toContain("No project has files yet.");
    await show({ [ID]: { path: "project-files/c1", items: [item("big.bin", "file", undefined, PROJECT_FILES_LARGE_BYTES)], folders: [], truncated: true, bytes: PROJECT_FILES_LARGE_BYTES } });
    expect(text()).toContain("There is more in the folder than is listed here.");
    expect(text()).toContain("That is a lot: ask the project to clear out what it no longer needs.");
  });

  it("is named in the Study only once there is a project", () => {
    expect(studyPagesShown(STUDY_PAGES, [])).toEqual(STUDY_PAGES.filter((page) => page !== "files"));
    expect(studyPagesShown(STUDY_PAGES, [LAUNCH])).toEqual(STUDY_PAGES);
    expect(STUDY_PAGES[STUDY_PAGES.indexOf("files") - 1]).toBe("memory");
  });
});
