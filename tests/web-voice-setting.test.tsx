// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebVoiceSettings } from "../src/web/protocol.js";

/** Each read answers from `answers` by path. */
const answers = new Map<string, unknown>();
const mutated: Array<[string, unknown]> = [];
let mutateAnswer: () => Promise<unknown> = () => Promise.resolve({});
vi.mock("../web/src/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../web/src/api.js")>();
  return {
    ...actual,
    api: (path: string) => {
      const answer = answers.get(path);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    mutate: (path: string, _method: string, body: unknown) => { mutated.push([path, body]); return mutateAnswer(); },
  };
});
const { Study } = await import("../web/src/study.js");
const { voiceLocaleLabel } = await import("../web/src/voice-setting.js");
const { ApiError } = await import("../web/src/api.js");
const { i18n } = await import("../web/src/i18n/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  answers.clear(); mutated.length = 0; mutateAnswer = () => Promise.resolve({});
  answers.set("/config", { missing: true, fields: [], truncated: false, modifiedAt: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

let reload = 0;
async function show(view: WebVoiceSettings | Error, live = true) {
  answers.set("/voice", view);
  reload++;
  await act(async () => root.render(createElement(Study, { page: "config", onPage: () => {}, reload,
    mutator: { live, bootstrap: live ? {} : undefined, refresh: async () => ({}) } as never })));
}
const picker = () => host.querySelector<HTMLButtonElement>("#voice-picker")!;
const card = () => host.querySelector('[aria-labelledby="voice-heading"]')!;
async function open() {
  await act(async () => {
    picker().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
}

describe("the voice language card", () => {
  it("names a locale in the page's language, with its code", () => {
    expect(voiceLocaleLabel("zh-CN", "en")).toBe("Chinese (China) · zh-CN");
    expect(voiceLocaleLabel("en-US", "zh-Hans")).toBe("英语（美国） · en-US");
    expect(voiceLocaleLabel("not a locale!", "en")).toBe("not a locale!");
  });

  it("shows the current language and offers the Mac's locales; a pick is sent and the card re-reads", async () => {
    await show({ language: "en-US", locales: ["en-US", "zh-CN"] });
    expect(picker().textContent).toContain("English (United States) · en-US");
    expect(picker().disabled).toBe(false);
    const items = await open();
    expect(items.map((item) => item.textContent)).toEqual(["English (United States) · en-US", "Chinese (China) · zh-CN"]);
    answers.set("/voice", { language: "zh-CN", locales: ["en-US", "zh-CN"] });
    await act(async () => { items[1].click(); });
    expect(mutated).toEqual([["/voice", { language: "zh-CN", confirm: true }]]);
    expect(picker().textContent).toContain("zh-CN");
  });

  it("says why a pick was refused", async () => {
    await show({ language: "en-US", locales: ["en-US", "zh-CN"] });
    mutateAnswer = () => Promise.reject(new ApiError(422, "unsupported_language"));
    const items = await open();
    await act(async () => { items[1].click(); });
    expect(card().querySelector('[role="alert"]')?.textContent).toBe("This Mac can't transcribe that language.");
  });

  it("each refusal in its own words; one it does not know, or no answer, as a failed save", async () => {
    const refused = async (error: Error) => {
      await show({ language: "en-US", locales: ["en-US", "zh-CN"] });
      mutateAnswer = () => Promise.reject(error);
      const items = await open();
      await act(async () => { items[1].click(); });
      return card().querySelector('[role="alert"]')?.textContent;
    };
    expect(await refused(new ApiError(503, "speech_unavailable"))).toBe("Speech recognition isn't available on this Mac.");
    expect(await refused(new ApiError(409, "speech_preparing"))).toBe("Getting speech recognition ready on this Mac (first use)…");
    expect(await refused(new ApiError(409, "epoch_changed"))).toBe("Tomo restarted. Reload the page and try again.");
    expect(await refused(new ApiError(500, "persist_failed"))).toBe("Couldn't save. Try again.");
    expect(await refused(new Error("down"))).toBe("Couldn't save. Try again.");
  });

  it("the note: the usual words while loading and when it can be picked, once connected when offline", async () => {
    answers.set("/voice", new Promise(() => {}));
    reload++;
    await act(async () => root.render(createElement(Study, { page: "config", onPage: () => {}, reload, mutator: { live: true, bootstrap: {}, refresh: async () => ({}) } as never })));
    const note = () => card().querySelector("[data-slot=card-description]")!.textContent;
    expect([note(), picker().textContent]).toEqual([i18n.t("common:voice.note"), "Loading…"]);
    await show({ language: "en-US", locales: ["en-US"] });
    expect(note()).toBe(i18n.t("common:voice.note"));
    await show({ language: "en-US", locales: ["en-US"] }, false);
    expect(note()).toBe("Shown once connected.");
    await show(new ApiError(503, "service_unavailable"));
    expect(picker().textContent).toBe("—");
  });

  it("while speech is being prepared says so and asks again until the locales come", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await show({ language: "en-US", locales: null, preparing: true });
      expect(picker().disabled).toBe(true);
      expect(card().textContent).toContain("Getting speech recognition ready");
      answers.set("/voice", { language: "en-US", locales: ["en-US", "zh-CN"] });
      await act(async () => { vi.advanceTimersByTime(5_000); });
      await act(async () => {});
      expect(picker().disabled).toBe(false);
      expect(card().textContent).not.toContain("Getting speech recognition ready");
    } finally { vi.useRealTimers(); }
  });

  it("is read-only without on-device speech, offline, or when the setting can't be read", async () => {
    await show({ language: "ja-JP", locales: null });
    expect(picker().disabled).toBe(true);
    expect(card().textContent).toContain("isn't available on this Mac");
    await show({ language: "en-US", locales: ["en-US"] }, false);
    expect(picker().disabled).toBe(true);
    await show(new ApiError(503, "service_unavailable"));
    expect(card().textContent).toContain("Couldn't read the voice setting.");
  });
});
