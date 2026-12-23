// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebCronJob } from "../src/web/protocol.js";
import { CronEditor } from "../web/src/cron-editor.js";
import type { Mutator } from "../web/src/study-ui.js";

/** The Cron page's form (web/src/cron-editor.tsx): what it sends, what it refuses before sending, and how it closes. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let sent: Array<{ url: string; method: string; body: Record<string, unknown> }>;
let answer: { status: number; body: unknown };
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sent = [];
  answer = { status: 200, body: { ok: true, job } };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const job = { id: "j1", name: "Water", enabled: true, revision: "a".repeat(64), schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Tokyo" }, scheduleLabel: "0 9 * * *",
  sessionKey: "dm:owner", message: "Drink", deleteAfterRun: false, createdAt: 0, nextRunAt: null, lastRunAt: null, lastStatus: null, interruptedAt: null } satisfies WebCronJob;
const mutator = { live: true, bootstrap: { csrfToken: "c", epoch: "e" }, refresh: async () => { throw new Error("unused"); } } as unknown as Mutator;

const field = (label: string) => [...host.querySelectorAll("label")].find((l) => l.textContent === label)!.control as HTMLInputElement | HTMLTextAreaElement;
/** As typing does: React reads the value through its own setter. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  act(() => { setter.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const submit = () => act(async () => { host.querySelector("form")!.requestSubmit(); });

it("sends only what changed: a new name, not the schedule left as it was (its zone kept on the server)", async () => {
  const onSaved = vi.fn();
  await act(async () => root.render(createElement(CronEditor, { job, mutator, onSaved, onCancel: () => {} })));
  type(field("Name") as HTMLInputElement, "  Water plants ");
  await submit();
  expect(sent).toEqual([{ url: "/api/v1/cron/j1", method: "PATCH", body: { revision: job.revision, confirm: true, name: "Water plants" } }]);
  expect(onSaved).toHaveBeenCalledWith(job);
});

it("sends a changed schedule with the job's zone, from the days and time", async () => {
  await act(async () => root.render(createElement(CronEditor, { job, mutator, onSaved: () => {}, onCancel: () => {} })));
  type(field("Time") as HTMLInputElement, "07:30");
  await act(async () => button("S").click()); // Saturday off (the first "S" in a Monday-first week)
  await submit();
  expect(sent[0]!.body).toEqual({ revision: job.revision, confirm: true, schedule: { kind: "cron", expr: "30 7 * * 0,1,2,3,4,5", tz: "Asia/Tokyo" } });
});

it("a new job: refuses an empty name and message before sending, then posts all three", async () => {
  const onSaved = vi.fn();
  await act(async () => root.render(createElement(CronEditor, { mutator, onSaved, onCancel: () => {} })));
  await submit();
  expect(sent).toEqual([]);
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Give it a name.");
  type(field("Name") as HTMLInputElement, "Stretch");
  await submit();
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Write what it should say.");
  type(field("Message"), "Time to stretch");
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Repeat")!.click());
  type(field("Every") as HTMLInputElement, "45");
  await act(async () => button("minutes").click());
  await submit();
  expect(sent).toEqual([{ url: "/api/v1/cron", method: "POST", body: { confirm: true, name: "Stretch", message: "Time to stretch", schedule: { kind: "every", everyMs: 45 * 60_000 } } }]);
  expect(onSaved).toHaveBeenCalled();
});

it("says why the server refused, keeps what was typed, and reads the list again when it is stale", async () => {
  const onStale = vi.fn(); const onSaved = vi.fn();
  await act(async () => root.render(createElement(CronEditor, { job, mutator, onSaved, onCancel: () => {}, onStale })));
  type(field("Message"), "Drink more");
  answer = { status: 422, body: { error: "unschedulable" } };
  await submit();
  expect(host.querySelector("[role=alert]")!.textContent).toBe("This schedule has no future run.");
  expect(field("Message").value).toBe("Drink more");
  answer = { status: 409, body: { error: "cron_running" } };
  await submit();
  expect(host.querySelector("[role=alert]")!.textContent).toBe("It's running now. Change the schedule after it finishes.");
  expect(onStale).not.toHaveBeenCalled();
  answer = { status: 409, body: { error: "cron_changed" } };
  await submit();
  expect(onStale).toHaveBeenCalledOnce();
  expect(onSaved).not.toHaveBeenCalled();
});

it("a refusal it has no words for says the change could not be confirmed", async () => {
  await act(async () => root.render(createElement(CronEditor, { job, mutator, onSaved: () => {}, onCancel: () => {} })));
  type(field("Message"), "Drink more");
  answer = { status: 500, body: { error: "disk_full" } };
  await submit();
  expect(host.querySelector("[role=alert]")!.textContent).toBe("The change could not be confirmed. Refresh and check the job before trying again.");
});

it("the preview says what the fields come to: a one-off by its time as typed, nothing while they are not a schedule", async () => {
  const preview = () => host.querySelector("[data-testid=cron-preview]")!.textContent;
  await act(async () => root.render(createElement(CronEditor, { job: { ...job, schedule: { kind: "at", at: "2099-01-01T09:00" } }, mutator, onSaved: () => {}, onCancel: () => {} })));
  expect(preview()).toBe("Once");
  await act(async () => root.render(createElement(CronEditor, { key: "daily", job: { ...job, schedule: { kind: "cron", expr: "0 9 * * *" } }, mutator, onSaved: () => {}, onCancel: () => {} })));
  expect(preview()).toBe("Every day at 9:00 AM");
  type(field("Time") as HTMLInputElement, "25:00");
  expect(preview()).toBe("");
});

it("Esc cancels and ⌘Enter saves, from any field", async () => {
  const onCancel = vi.fn();
  await act(async () => root.render(createElement(CronEditor, { job, mutator, onSaved: () => {}, onCancel })));
  const message = field("Message");
  type(message, "Drink water");
  await act(async () => { message.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
  expect(sent).toHaveLength(1);
  await act(async () => { message.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(onCancel).toHaveBeenCalledOnce();
});
