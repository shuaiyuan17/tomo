// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebBootstrap } from "../web/src/api.js";
import type { MessageInput, WebRequest, WebSession } from "../src/web/protocol.js";

/** Each send waits here until the test answers it. */
const posts: { input: MessageInput; accept: () => void }[] = [];
vi.mock("../web/src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/api.js")>()),
  sendMessage: (input: MessageInput) => new Promise<WebRequest>((resolve) => {
    posts.push({ input, accept: () => resolve({ requestId: input.requestId, state: "accepted" } as unknown as WebRequest) });
  }),
  uploadImage: async (file: File) => ({ uploadId: `up-${file.name}`, type: file.type, size: file.size, kind: "image" as const }),
  discardUpload: () => undefined,
  readStagedUpload: async () => undefined,
}));
const { Composer } = await import("../web/src/composer.js");
const { askAbout } = await import("../web/src/ask.js");
const { createWebStore } = await import("../web/src/use-web.js");
const { keepDroppedFilesFromBrowser } = await import("../web/src/uploads.js");
const { TooltipProvider } = await import("../web/src/components/ui/tooltip.js");
type Handle = import("../web/src/composer.js").ComposerHandle;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const owner = { id: "owner", kind: "dm", title: "Me", writable: true } as unknown as WebSession;
const space = { id: "space-1", kind: "space", title: "Garden", writable: true, attachments: "none" } as unknown as WebSession;
const pictureSpace = { ...space, attachments: "images" } as WebSession;

let root: Root;
let host: HTMLElement;
let store: ReturnType<typeof createWebStore>;
const handle = createRef<Handle>();
/** The composer under the conversation on screen, as the conversation view passes it. */
const show = (session: WebSession, filesOn = session.kind !== "space") => act(async () => {
  root.render(createElement(TooltipProvider, null, createElement(Composer, {
    handle, store, session, sessionId: session.id, agent: "Tomo", turnActive: false,
    canAttach: session.attachments !== "none", uploadsOn: session.attachments !== "none", filesOn,
    claim: () => undefined, onSending: () => undefined, onAccepted: () => undefined, onSent: () => undefined, onDismiss: () => undefined,
  })));
});
const field = () => host.querySelector("textarea")!;
const write = (text: string) => act(async () => {
  // React reads the value through the element's own setter.
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const press = () => act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const said = () => [...host.querySelectorAll("[role=status]")].map((el) => el.textContent ?? "").join(" | ");

beforeEach(() => {
  posts.length = 0;
  sessionStorage.clear();
  URL.createObjectURL = () => "blob:preview";
  URL.revokeObjectURL = () => undefined;
  store = createWebStore();
  store.setState((old) => ({ ...old, connection: "live", bootstrap: { csrfToken: "t", epoch: "e", ownerId: "owner" } as unknown as WebBootstrap }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("a message accepted while another conversation is on screen", () => {
  it("leaves the draft of the conversation it was written in", async () => {
    await show(owner);
    await write("on my way");
    await press();
    expect(posts.map((post) => [post.input.targetId, post.input.text])).toEqual([["owner", "on my way"]]);

    // The owner looks at a space, and writes there, while the send is still out.
    await show(space);
    expect(field().value).toBe("");
    await write("on my way, to the garden");
    await act(async () => { posts[0]!.accept(); });
    // The space's own words are not the message that was sent, even where they start alike.
    expect(field().value).toBe("on my way, to the garden");

    // Back where it was written: the sent text is not in the field to be sent again.
    await show(owner);
    expect(field().value).toBe("");
  });

  it("keeps what was written after it in that conversation", async () => {
    await show(owner);
    await write("first");
    await press();
    await write("first and then more");
    await show(space);
    await act(async () => { posts[0]!.accept(); });
    await show(owner);
    expect(field().value).toBe("and then more");
  });

  it("answered while its own conversation shows, the text leaves the field as before", async () => {
    await show(owner);
    await write("hello");
    await press();
    await show(space);
    await show(owner);
    expect(field().value).toBe("hello");
    await act(async () => { posts[0]!.accept(); });
    expect(field().value).toBe("");
  });
});

describe("a Shelf file asked about, and another conversation opened before sending", () => {
  const strip = () => host.querySelector('[role=group][aria-label="Chatting about a Shelf file"]')?.textContent ?? "";
  const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(done)); });
  const ask = async () => { await act(async () => askAbout({ path: "plan.md", title: "Kyoto plan" }, "owner")); await frame(); };

  it("waits in the owner's conversation with the draft, never goes with a space's message, and takes no focus when it is back", async () => {
    await show(owner);
    await ask();
    expect(document.activeElement).toBe(field());
    await write("what is missing?");
    await show(space);
    expect(strip()).toBe("");
    await write("water the beds");
    await press();
    expect(posts[0]!.input).toMatchObject({ targetId: "space-1", text: "water the beds" });
    expect(posts[0]!.input).not.toHaveProperty("shelf");
    await act(async () => { posts[0]!.accept(); });

    field().blur();
    await show(owner);
    await frame();
    expect(strip()).toContain("Kyoto plan");
    expect(field().value).toBe("what is missing?");
    expect(document.activeElement).not.toBe(field());
    await press();
    expect(posts[1]!.input).toMatchObject({ targetId: "owner", text: "what is missing?", shelf: { path: "plan.md" } });
  });

  it("asked in a project, waits for that project's composer and no other's", async () => {
    await show(owner);
    await act(async () => askAbout({ path: "plan.md", title: "Kyoto plan", quote: "Three days." }, "space-1"));
    expect(strip()).toBe("");
    await show(space);
    expect(strip()).toContain("Three days.");
    await write("why three?");
    await press();
    expect(posts[0]!.input).toMatchObject({ targetId: "space-1", shelf: { path: "plan.md", quote: "Three days." } });
  });

  it("let go after it came back, it does not come back again", async () => {
    await show(owner);
    await ask();
    await show(space);
    await show(owner);
    expect(strip()).toContain("Kyoto plan");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid=ask-strip] button')!.click(); });
    expect(strip()).toBe("");
    await show(space);
    await show(owner);
    expect(strip()).toBe("");
  });

  it("sent just before the switch, it is not there on return", async () => {
    await show(owner);
    await ask();
    await write("what is missing?");
    await press();
    await show(space);
    await act(async () => { posts[0]!.accept(); });
    await show(owner);
    expect(strip()).toBe("");
    expect(field().value).toBe("");
  });
});

describe("a file dragged onto the page", () => {
  const drag = (type: string, types: string[]) => {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { types } });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("is kept from the browser wherever it enters, hovers or lands; a drag of anything else is left alone", () => {
    expect(drag("drop", ["Files"])).toBe(false);
    keepDroppedFilesFromBrowser();
    // On entering too: a file let go right after it entered an element gets no dragover there.
    expect(["dragenter", "dragover", "drop"].map((type) => drag(type, ["Files"]))).toEqual([true, true, true]);
    expect(["dragenter", "dragover", "drop"].map((type) => drag(type, ["text/plain"]))).toEqual([false, false, false]);
  });
});

describe("files offered where none are taken", () => {
  const picture = new File(["x"], "cat.png", { type: "image/png" });

  const OFF = "saveInboundImages is false";
  const pdf = () => new File(["x"], "a.pdf", { type: "application/pdf" });
  const paste = (file: File) => act(async () => {
    field().dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { types: ["Files"], items: [{ kind: "file", type: file.type, getAsFile: () => file }] },
    }));
  });

  it("a space whose pictures are off in the config says so, and attaches nothing", async () => {
    await show(space);
    expect(said()).not.toContain(OFF);
    await act(async () => { handle.current!.attach([picture]); });
    expect(said()).toContain(OFF);
    expect(host.querySelectorAll("li")).toHaveLength(0);
    // The note belonged to the space.
    await show(owner);
    expect(said()).not.toContain(OFF);
  });

  it("a space's picker lists pictures, a picture pasted there is attached, and any other file is refused aloud", async () => {
    await show(pictureSpace);
    expect(host.querySelector("input[type=file]")!.getAttribute("accept")).toContain("image/png");
    expect(host.querySelector('button[aria-label="Attach images"]')!.hasAttribute("disabled")).toBe(false);
    await paste(pdf());
    expect(said()).toContain("Only PNG");
    expect(host.querySelectorAll("li")).toHaveLength(0);
    await paste(picture);
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(said()).not.toContain("Only PNG");
    // The owner's own picker lists every file, as before.
    await show(owner);
    expect(host.querySelector("input[type=file]")!.hasAttribute("accept")).toBe(false);
    expect(host.querySelectorAll("li")).toHaveLength(0);
  });

  it("the owner's own conversation attaches them and says nothing", async () => {
    await show(owner);
    await act(async () => { handle.current!.attach([picture]); });
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(said()).not.toContain(OFF);
  });
});
