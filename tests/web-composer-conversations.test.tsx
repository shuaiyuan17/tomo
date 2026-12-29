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
const { createWebStore } = await import("../web/src/use-web.js");
const { TooltipProvider } = await import("../web/src/components/ui/tooltip.js");
type Handle = import("../web/src/composer.js").ComposerHandle;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const owner = { id: "owner", kind: "dm", title: "Me", writable: true } as unknown as WebSession;
const space = { id: "space-1", kind: "space", title: "Garden", writable: true } as unknown as WebSession;

let root: Root;
let host: HTMLElement;
let store: ReturnType<typeof createWebStore>;
const handle = createRef<Handle>();
/** The composer under the conversation on screen, as the conversation view passes it (attachments: the owner's own conversation only). */
const show = (session: WebSession) => act(async () => {
  root.render(createElement(TooltipProvider, null, createElement(Composer, {
    handle, store, session, sessionId: session.id, agent: "Tomo", turnActive: false,
    canAttach: session.kind !== "space", uploadsOn: true, filesOn: true,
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

describe("files offered where none are taken", () => {
  const picture = new File(["x"], "cat.png", { type: "image/png" });

  it("a space says it takes no attachments, and attaches nothing", async () => {
    await show(space);
    expect(said()).not.toContain("A space takes no attachments.");
    await act(async () => { handle.current!.attach([picture]); });
    expect(said()).toContain("A space takes no attachments.");
    expect(host.querySelectorAll("li")).toHaveLength(0);
    // The note belonged to the space.
    await show(owner);
    expect(said()).not.toContain("A space takes no attachments.");
  });

  it("the owner's own conversation attaches them and says nothing", async () => {
    await show(owner);
    await act(async () => { handle.current!.attach([picture]); });
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(said()).not.toContain("A space takes no attachments.");
  });
});
