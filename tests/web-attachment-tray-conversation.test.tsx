// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap } from "../web/src/api.js";

vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  uploadImage: async (file: File) => ({ uploadId: `up-${file.name}`, type: file.type, size: file.size, kind: "image" as const }),
  discardUpload: () => undefined,
  readStagedUpload: async () => undefined,
}));
const { useAttachments } = await import("../web/src/use-attachments.js");
const { attachmentKinds, captureSend, noteText, trayOwner } = await import("../web/src/uploads.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bootstrap = { csrfToken: "t", epoch: "e" } as unknown as WebBootstrap;
const refresh = async () => bootstrap;
const picture = (name: string) => new File(["x"], name, { type: "image/png" });

let root: Root;
let tray: ReturnType<typeof useAttachments>;
/** The composer's tray while `target` is on screen: undefined for a conversation that takes no attachments. */
function Probe({ target, files }: { target: string | undefined; files: boolean }) {
  tray = useAttachments(bootstrap, refresh, target, { images: true, files });
  return null;
}
const show = (target: string | undefined, files = false) => act(async () => { root.render(createElement(Probe, { target, files })); });
beforeEach(() => {
  sessionStorage.clear();
  URL.createObjectURL = () => "blob:preview";
  URL.revokeObjectURL = () => undefined;
  root = createRoot(document.createElement("div"));
});
afterEach(() => { act(() => root.unmount()); });

describe("the attachment tray belongs to the conversation it was filled in", () => {
  it("the tray is the conversation's own only where the owner writes and attachments are taken", () => {
    expect(trayOwner({ id: "owner", kind: "dm", writable: true })).toBe("owner");
    // A server that does not say, or says none, for a space that is no project.
    expect(trayOwner({ id: "space-1", kind: "space", writable: true })).toBeUndefined();
    expect(trayOwner({ id: "space-1", kind: "space", writable: true, attachments: "none" })).toBeUndefined();
    expect(trayOwner({ id: "space-1", kind: "space", writable: true, attachments: "images" })).toBe("space-1");
    // A project works with tools, so it takes files as the DM does.
    expect(trayOwner({ id: "space-2", kind: "space", writable: true, project: true })).toBe("space-2");
    expect(trayOwner({ id: "group-1", kind: "group", writable: false })).toBeUndefined();
    expect(trayOwner(undefined)).toBeUndefined();
  });

  it("a space that is no project takes pictures and no other file, whatever is taken elsewhere", () => {
    const both = { screen: true, uploads: true, files: true };
    expect(attachmentKinds({ kind: "space", writable: true, attachments: "images" }, both)).toEqual({ images: true, files: false });
    expect(attachmentKinds({ kind: "space", writable: true, attachments: "none" }, both)).toEqual({ images: false, files: false });
    expect(attachmentKinds({ kind: "space", writable: true }, both)).toEqual({ images: false, files: false });
    expect(attachmentKinds({ kind: "space", writable: true, project: true, attachments: "all" }, both)).toEqual({ images: true, files: true });
    expect(attachmentKinds({ kind: "dm", writable: true, attachments: "all" }, both)).toEqual({ images: true, files: true });
  });

  it("two conversations that both take pictures each have their own, and a file for the one that takes none is left out aloud", async () => {
    await show("owner", true);
    await act(async () => { tray.add([picture("cat.png")]); });
    await show("space-1");
    expect(tray.items).toEqual([]);
    await act(async () => { tray.add([picture("dog.png"), new File(["x"], "notes.pdf", { type: "application/pdf" })]); });
    expect(captureSend(tray.items).ids).toEqual(["up-dog.png"]);
    expect(noteText(tray.note)).toContain("Only PNG");
    expect(Object.keys(sessionStorage).sort()).toEqual(["tomo-tray:owner", "tomo-tray:space-1"]);
    expect(tray.survivesReload()).toBe(true);

    await show("owner", true);
    expect(tray.items.map((item) => item.file.name)).toEqual(["cat.png"]);
    expect(tray.note).toEqual([]);
    act(() => { tray.take(captureSend(tray.items).keys); });
    expect(Object.keys(sessionStorage)).toEqual(["tomo-tray:space-1"]);
    await show("space-1");
    expect(captureSend(tray.items).ids).toEqual(["up-dog.png"]);
  });

  it("a picture attached there is not in the tray of a conversation that takes none, and is back on return", async () => {
    await show("owner");
    await act(async () => { tray.add([picture("cat.png")]); });
    expect(tray.items.map((item) => [item.file.name, item.status])).toEqual([["cat.png", "done"]]);

    // A space, or a group that is only read: a message sent from here carries nothing of the other's.
    await show(undefined);
    expect(tray.items).toEqual([]);
    expect(captureSend(tray.items).ids).toEqual([]);

    await show("owner");
    expect(tray.items.map((item) => item.file.name)).toEqual(["cat.png"]);
    expect(captureSend(tray.items).ids).toEqual(["up-cat.png"]);
  });

  it("what it keeps for a reload stays under its own conversation while another is on screen", async () => {
    await show("owner");
    await act(async () => { tray.add([picture("cat.png")]); });
    await show(undefined);
    // A send that began before the switch still takes what it captured.
    act(() => { tray.take([]); });
    expect(Object.keys(sessionStorage)).toEqual(["tomo-tray:owner"]);
    expect(tray.survivesReload()).toBe(true);
  });
});
