import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentItem, ToolActivity, ToolOutcome, WebSession } from "../src/web/protocol.js";
import { viewRows, type ToolRow } from "../web/src/subagent.js";
import { ActivityCard } from "../web/src/activity-card.js";
import { ActivityEnvProvider, type ActivityEnv } from "../web/src/activity-env.js";
import { formatDate } from "../web/src/i18n/format.js";
import { i18n } from "../web/src/i18n/index.js";

// The markup of the send, to-do and schedule cards in every shape their fields take, pinned whole: what a
// person sees and what a screen reader hears. A time in the reader's zone stands as <when>, so no machine's
// zone is in it. A running card counts from its call's time to now, so now is pinned.

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(61_000);
  await i18n.changeLanguage("en");
});
afterAll(() => { vi.useRealTimers(); });

const I = (tool: string) => `mcp__tomo-internal__${tool}`;
let n = 0;
type Result = { outcome?: ToolOutcome; isError?: boolean; reason?: string };
const call = (activity: ToolActivity, result?: Result): SubagentItem[] => {
  const id = `toolu_${++n}`;
  return [{ kind: "tool", id: `${n}:0`, toolUseId: id, name: I(activity.kind), summary: activity.kind, input: "{}", inputTruncated: false, ts: 1_000, activity },
    ...(result ? [{ kind: "result" as const, id: `${n}:1`, toolUseId: id, output: "ok", truncated: false, isError: result.isError === true, ts: 3_000,
      ...(result.outcome ? { outcome: result.outcome } : {}), ...(result.reason ? { reason: result.reason } : {}) }] : [])];
};
const rowsOf = (items: SubagentItem[]) => viewRows(items) as unknown as readonly [ToolRow, ...ToolRow[]];
const AT = Date.UTC(2026, 10, 15, 16, 30);
const WHEN = () => formatDate(AT, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** The card's markup, with the ids this file makes and a time in the reader's zone stood in for. */
function markup(rows: readonly [ToolRow, ...ToolRow[]], { running = false, env }: { running?: boolean; env?: ActivityEnv } = {}): string {
  const el = createElement(ActivityCard, { rows, running, rawOpen: false, onRawOpen: () => undefined });
  return renderToStaticMarkup(env ? createElement(ActivityEnvProvider, { value: env }, el) : el)
    .replaceAll(WHEN(), "<when>").replace(/toolu_\d+/g, "toolu_N");
}
const one = (activity: ToolActivity, result?: Result, options?: { running?: boolean; env?: ActivityEnv }) => markup(rowsOf(call(activity, result)), options);
const session = (id: string, title: string) => ({ id, title }) as WebSession;

describe("send_message card markup", () => {
  const send = (over: Partial<Extract<ToolActivity, { kind: "send_message" }>> = {}): ToolActivity =>
    ({ kind: "send_message", target: "telegram:-2", mode: "direct", text: "Poll Friday.", chars: 12, ...over });
  it("by target, mode, state and what it carries", () => {
    const env: ActivityEnv = { sessions: [session("w-club", "Club"), session("w-blank", "")], sessionId: "w-here", ownerConversation: true };
    const shapes: Record<string, string> = {
      "titled session": one(send({ targetId: "w-club" }), { outcome: {} }, { env }),
      "untitled session": one(send({ targetId: "w-blank", target: "imessage:+1" }), { outcome: {} }, { env }),
      "unknown session, web": one(send({ targetId: "w-gone", target: "web:x" }), { outcome: {} }, { env }),
      "unknown channel": one(send({ target: "signal:9" }), { outcome: {} }),
      "to the owner": one(send({ toOwner: true, target: "telegram:1" }), { outcome: {} }),
      "to the owner, here": one(send({ toOwner: true }), { outcome: {} }, { env }),
      "to the owner, not the owner's chat": one(send({ toOwner: true }), { outcome: {} }, { env: { sessions: [] } }),
      "to this chat": one(send({ targetId: "w-here" }), { outcome: {} }, { env }),
      "to this chat, noted": one(send({ targetId: "w-here" }), { outcome: { note: "Held for quiet hours" } }, { env }),
      "to this chat, running": one(send({ targetId: "w-here" }), undefined, { running: true, env }),
      "delegate": one(send({ mode: "delegate" }), { outcome: {} }),
      "delegate to the owner": one(send({ mode: "delegate", toOwner: true }), { outcome: {} }),
      "running": one(send(), undefined, { running: true }),
      "no result": one(send()),
      "failed": one(send(), { isError: true, reason: "chat not found" }),
      "no text, all attachments": one(send({ text: "", media: ["a.png", "b.pdf"], stickers: 2, replyTo: "earlier", effect: "confetti" }), { outcome: {} }),
      "a reply only": one(send({ replyTo: "earlier" }), { outcome: {} }),
      "an effect only": one(send({ effect: "slam", media: [] }), { outcome: {} }),
      "truncated": one(send({ textTruncated: true }), { outcome: {} }),
    };
    expect(shapes).toMatchSnapshot();
  });
});

describe("to-do card markup", () => {
  const add = (over: Partial<Extract<ToolActivity, { kind: "todo_add" }>> = {}): ToolActivity =>
    ({ kind: "todo_add", title: "Renew passport", next: "Book a slot", waitingOn: "me", ...over });
  const resolve = (over: Partial<Extract<ToolActivity, { kind: "todo_resolve" }>>): ToolActivity => ({ kind: "todo_resolve", id: "t7", action: "done", ...over });
  it("each action, state and line of small print", () => {
    const shapes: Record<string, string> = {
      "add": one(add({ waitingOn: "owner" }), { outcome: { id: "t9" } }),
      "add, review in": one(add({ reviewIn: "3d", waitingOn: "external" }), { outcome: {} }),
      "add, review as printed": one(add({ reviewIn: "3d" }), { outcome: { review: "Nov 17" } }),
      "add, due": one(add(), { outcome: { review: "Nov 1", due: true } }),
      "add, running": one(add(), undefined, { running: true }),
      "add, no result": one(add()),
      "add, failed": one(add(), { isError: true, reason: "too many open" }),
      "add, failed without a reason": one(add(), { isError: true }),
      "done": one(resolve({ evidence: "Merged #12" }), { outcome: { title: "Ship it" } }),
      "done, no evidence": one(resolve({}), { outcome: { id: "t8", title: "Ship it" } }),
      "drop": one(resolve({ action: "drop", reason: "moot" }), { outcome: { title: "Old" } }),
      "drop, no reason": one(resolve({ action: "drop" }), { outcome: { title: "Old" } }),
      "snooze, until": one(resolve({ action: "snooze", until: "Nov 20", reason: "waiting" }), { outcome: { title: "Later" } }),
      "snooze, as printed": one(resolve({ action: "snooze", until: "Nov 20" }), { outcome: { title: "Later", review: "Nov 21", snoozes: 2, maxSnoozes: 3 } }),
      "snooze, bare": one(resolve({ action: "snooze" }), { outcome: { title: "Later", snoozes: 1 } }),
      "handoff": one(resolve({ action: "handoff", next: "Ask Sam" }), { outcome: { title: "Pass" } }),
      "handoff, no next": one(resolve({ action: "handoff" }), { outcome: { title: "Pass" } }),
      "resolve, running": one(resolve({ action: "snooze", until: "Nov 20" }), undefined, { running: true }),
      "resolve, no result": one(resolve({ action: "drop", reason: "moot" })),
      "resolve, failed": one(resolve({ action: "drop" }), { isError: true, reason: "not found" }),
      "several, one unknown": markup(rowsOf([...call(add(), { outcome: {} }), ...call(resolve({ action: "drop" }))])),
    };
    expect(shapes).toMatchSnapshot();
  });
});

describe("a to-do call from a newer daemon", () => {
  it("a resolve with an action this page does not know prints no small print under its line", () => {
    const shown = one({ kind: "todo_resolve", id: "t7", action: "archive", reason: "old" } as never, undefined, { running: true });
    const line = /<li data-todo-line="archive"[^]*?<\/li>/.exec(shown)?.[0] ?? "";
    expect(line).not.toBe("");
    expect(line.match(/<p /g)).toHaveLength(1);
    expect(line).not.toContain("old");
  });
});

describe("schedule card markup", () => {
  const schedule = (over: Partial<Extract<ToolActivity, { kind: "schedule_create" }>> = {}): ToolActivity =>
    ({ kind: "schedule_create", name: "Water", schedule: "0 9 * * *", message: "Drink", ...over });
  it("once or recurring, each way of saying when, where it delivers, and each state", () => {
    const env: ActivityEnv = { sessions: [session("w-club", "Club"), session("w-blank", "")] };
    const shapes: Record<string, string> = {
      "once by date": one(schedule({ schedule: "2026-11-15T16:30" }), { outcome: { id: "j1", firesOnce: true, nextRunAt: AT } }),
      "once by lifecycle, no next run": one(schedule(), { outcome: { id: "j1", lifecycle: "once" } }),
      "once asked, no result": one(schedule({ once: true })),
      "every": one(schedule({ schedule: "every 2h" }), { outcome: { id: "j2", everyMs: 7_200_000, nextRunAt: AT } }),
      "cron in a zone": one(schedule(), { outcome: { id: "j3", cron: "0 9 * * *", tz: "Europe/Paris", nextRunAt: AT } }),
      "cron": one(schedule(), { outcome: { id: "j3", cron: "0 9 * * *" } }),
      "as asked": one(schedule(), { outcome: {} }),
      "delivers to a titled session": one(schedule({ session: "telegram:-2", sessionId: "w-club" }), { outcome: { id: "j4", cron: "0 9 * * *" } }, { env }),
      "delivers to an untitled one": one(schedule({ session: "telegram:-3", sessionId: "w-blank" }), { outcome: { id: "j4" } }, { env }),
      "delivers to one not listed": one(schedule({ session: "telegram:-4" }), { outcome: { id: "j4" } }, { env }),
      "running": one(schedule(), undefined, { running: true }),
      "failed": one(schedule(), { isError: true, reason: "bad cron" }),
      "truncated": one(schedule({ messageTruncated: true }), { outcome: { id: "j5" } }),
    };
    expect(shapes).toMatchSnapshot();
  });
});
