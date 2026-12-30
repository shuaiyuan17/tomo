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
const { captureSend, trayOwner } = await import("../web/src/uploads.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bootstrap = { csrfToken: "t", epoch: "e" } as unknown as WebBootstrap;
const refresh = async () => bootstrap;
const picture = (name: string) => new File(["x"], name, { type: "image/png" });

let root: Root;
let tray: ReturnType<typeof useAttachments>;
/** The composer's tray while `target` is on screen: undefined for a conversation that takes no attachments. */
function Probe({ target }: { target: string | undefined }) {
  tray = useAttachments(bootstrap, refresh, target);
  return null;
}
const show = (target: string | undefined) => act(async () => { root.render(createElement(Probe, { target })); });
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
    expect(trayOwner({ id: "space-1", kind: "space", writable: true })).toBeUndefined();
    // A project works with tools, so it takes files as the DM does.
    expect(trayOwner({ id: "space-2", kind: "space", writable: true, project: true })).toBe("space-2");
    expect(trayOwner({ id: "group-1", kind: "group", writable: false })).toBeUndefined();
    expect(trayOwner(undefined)).toBeUndefined();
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
