import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * i18n at run time: locale matching, owner text, the `Intl` locale formatters
 * receive, and how errors are translated. config `locale` is a live mock each
 * test sets; it is unset again after every test.
 */
const live = { config: { locale: null as "en" | "zh-Hans" | null } };
vi.mock("../src/config.js", () => ({ config: live.config }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { isLocale, localeName, matchLocale, resolveLocale } = await import("../src/i18n/locales.js");
const { formatDateTime, formatLocale, formatNumber, joinText, raw } = await import("../src/i18n/index.js");
const { errorDetail } = await import("../src/i18n/error-detail.js");
const { formatReset } = await import("../src/agent/usage.js");
const { formatTaskList } = await import("../src/agent/tasks-command.js");
const { FileLockTimeoutError } = await import("../src/file-lock.js");
const { TodoStoreConflictError, TodoStoreReadError } = await import("../src/todos/store.js");
const { RewindError, SessionHistoryChangedError } = await import("../src/agent/session-rewind.js");
const { ClaudeLoginError } = await import("../src/agent/claude-login.js");
const { McpLoginError } = await import("../src/mcp/oauth.js");

afterEach(() => { live.config.locale = null; });

describe("locale matching", () => {
  it.each([
    ["en", "en"], ["en-US", "en"], ["en-GB", "en"],
    ["zh", "zh-Hans"], ["zh-CN", "zh-Hans"], ["zh-SG", "zh-Hans"], ["zh-Hans", "zh-Hans"], ["zh-Hans-HK", "zh-Hans"],
  ])("%s → %s", (tag, want) => expect(matchLocale(tag)).toBe(want));

  it.each(["zh-TW", "zh-HK", "zh-Hant", "fr-FR", "ja", "", "not a tag!"])("%s → no match (Traditional Chinese is not shown Simplified)", (tag) => {
    expect(matchLocale(tag)).toBeNull();
  });

  it("takes the first candidate that matches, else English", () => {
    expect(resolveLocale(undefined, "fr", "zh-CN", "en")).toBe("zh-Hans");
    expect(resolveLocale(null, "en-US", "zh-CN")).toBe("en");
    expect(resolveLocale("ja", "zh-TW")).toBe("en");
    expect(resolveLocale()).toBe("en");
  });

  it("knows only the shipped locales", () => {
    expect(isLocale("zh-Hans")).toBe(true);
    expect(isLocale("zh")).toBe(false);
    expect(isLocale(undefined)).toBe(false);
  });

  it("names each locale in itself", () => {
    expect(localeName("en")).toBe("English");
    expect(localeName("zh-Hans")).toBe("简体中文");
  });
});

describe("owner text", () => {
  it("passes raw text through unchanged and joins parts", () => {
    expect(joinText([raw("a"), raw("b")])).toBe("a\nb");
    expect(joinText([raw("a"), raw("b")], " · ")).toBe("a · b");
  });
});

/**
 * Dates and numbers with config `locale` unset must be formatted exactly as
 * before there was a setting: `Intl` is handed `undefined` (the system's
 * own default, whatever it is, en-GB or de-DE), never an explicit "en".
 * Only a configured locale is passed through. The process default cannot
 * be changed from inside a test, so the locale argument each formatter
 * receives is what is checked.
 */
const AT = Date.UTC(2026, 10, 19, 15, 4, 0);

/** The first argument (the locale) of every call to `method`. */
function localesPassedTo<T extends object>(target: T, method: keyof T, run: () => void): unknown[] {
  const spy = vi.spyOn(target, method as never);
  try { run(); return spy.mock.calls.map((call) => (call as unknown[])[0]); } finally { spy.mockRestore(); }
}

describe("Intl locale when config locale is unset", () => {
  it("is undefined, the system default, not an explicit English", () => {
    expect(formatLocale()).toBeUndefined();
    expect(localesPassedTo(Date.prototype, "toLocaleString", () => formatDateTime(AT))).toEqual([undefined]);
    expect(formatDateTime(AT)).toBe(new Date(AT).toLocaleString());
    expect(formatNumber(1234567)).toBe((1234567).toLocaleString());
  });

  it("reaches the /usage reset clock and the /tasks clock unchanged from before", () => {
    const resetsAt = new Date(AT + 3 * 86_400_000).toISOString();
    expect(localesPassedTo(Date.prototype, "toLocaleTimeString", () => formatReset(resetsAt, AT, formatLocale()))).toEqual([undefined]);
    expect(formatReset(resetsAt, AT, formatLocale()).countdown).toBe("3d 0h");
    // /tasks has always written a 24-hour en-US clock.
    const list = { running: [], ended: [{ taskId: "t", taskType: "local_bash", description: "build", state: "completed", startedAt: AT - 60_000, endedAt: AT } as never] };
    expect(localesPassedTo(Date.prototype, "toLocaleTimeString", () => formatTaskList(list, { now: AT, locale: formatLocale() }))).toEqual(["en-US"]);
  });
});

describe("Intl locale when config locale is zh-Hans", () => {
  it("is passed through, and the output is Chinese", () => {
    live.config.locale = "zh-Hans";
    expect(formatLocale()).toBe("zh-Hans");
    expect(formatDateTime(AT)).toBe(new Date(AT).toLocaleString("zh-Hans"));
    const resetsAt = new Date(AT + 3 * 86_400_000).toISOString();
    const reset = formatReset(resetsAt, AT, formatLocale());
    expect(reset.countdown).toBe("3 天 0 小时");
    expect(reset.clock).toMatch(/月/);
    const list = { running: [], ended: [{ taskId: "t", taskType: "local_bash", description: "build", state: "completed", startedAt: AT - 60_000, endedAt: AT } as never] };
    expect(localesPassedTo(Date.prototype, "toLocaleTimeString", () => formatTaskList(list, { now: AT, locale: formatLocale() }))).toEqual(["zh-Hans"]);
    expect(formatTaskList(list, { now: AT, locale: formatLocale() })).toMatch(/^任务 · 今天 0 个运行中，1 个已完成\n✓ build · bash · 1 分钟 · /);
  });
});

/**
 * errorDetail: our own failures are translated by kind (their English
 * `.message` unchanged, for logs and the model); anything else is passed
 * through as its own words.
 */
const ours = () => [
  new FileLockTimeoutError("/x/todos.lock", 5000, 42),
  new TodoStoreReadError("/x/todos.json", new Error("Unexpected token n")),
  new TodoStoreConflictError("/x/todos.json"),
  new RewindError({ kind: "too_few", count: 2 }),
  new SessionHistoryChangedError("writing"),
  new ClaudeLoginError({ kind: "exited", code: 1 }),
  new ClaudeLoginError({ kind: "verification_failed", detail: "Invalid API key" }),
  new McpLoginError("unknown_server", "github"),
];

describe("errorDetail", () => {
  it("with locale unset, is exactly each error's English message", () => {
    for (const err of ours()) expect(errorDetail(err)).toBe(err.message);
  });

  it("under zh-Hans, translates our fixed text and keeps paths and outside detail as they are", () => {
    live.config.locale = "zh-Hans";
    expect(ours().map((err) => errorDetail(err))).toEqual([
      "5000 毫秒内没能拿到锁 /x/todos.lock（被进程 42 占用）",
      "无法读取待办存储：/x/todos.json（Unexpected token n）。没有做任何改动，请修复或恢复这个文件。",
      "待办存储在写入时被改动了：/x/todos.json。没有覆盖任何内容，请再试一次。",
      "当前上下文里只有 2 条记录的用户消息可以回退。更早或已压缩的消息可能无法回退；/new 可以重新开始。",
      "session 记录还在写入中，请稍后再试 /rewind。",
      "Claude 登录没有完成（退出码 1）",
      "Claude 登录验证失败：Invalid API key",
      "没有名为“github”的外部 MCP 服务器",
    ]);
  });

  it("passes an outside error through as written", () => {
    live.config.locale = "zh-Hans";
    expect(errorDetail(Object.assign(new Error("EACCES: permission denied, open '/x'"), { code: "EACCES" }))).toBe("EACCES: permission denied, open '/x'");
  });
});
