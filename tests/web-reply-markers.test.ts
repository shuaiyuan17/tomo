import { describe, expect, it } from "vitest";
import { parseSendMarker, sendMarkerLabel } from "../web/src/send-marker.js";
import { findQuoted, messageText, parseReply, quotableText } from "../web/src/reply.js";
import { quoteWords } from "../web/src/quote-words.js";
import { parseTapback, quoteFor, reactionKind } from "../web/src/reactions.js";
import { formatReactionMarker, formatReplyContextMarker } from "../src/channels/text-utils.js";
import { messageInputSchema, type HistoryMessage } from "../src/web/protocol.js";

// The markers a message carries in the transcript ([proactive], [via …],
// [replying to: …], [reacting to: …] [tapback: …]) and how the web chat reads
// them back. Which reactions a message shows: web-reactions.test.ts.

const msg = (id: string, role: HistoryMessage["role"], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role, content, timestamp: Number(id), channel: "web", ...extra });

describe("a quote as shown", () => {
  const shown = (text: string) => quoteWords(parseReply(`${formatReplyContextMarker(text)} yes`).reply!.excerpt!);
  it("is words, not markdown source: code, a fence the cut left open, bold, links, a heading, a list, a table", () => {
    expect(shown("Found it. `tasks.e2e.ts` waits for:\n\n```ts\n// tests/e2e/tasks.e2e.ts\nawait x;\n```")).toMatch(/^Found it\. tasks\.e2e\.ts waits for: \/\/ tests.*…$/);
    expect(shown("**Total:** see [the plan](/p), ~~old~~ _new_")).toBe("Total: see the plan, old new");
    expect(shown("**要点：**后面的话，**很重要")).toBe("要点：后面的话，**很重要");
    expect(shown("Run **`npm test` first**")).toBe("Run npm test first");
    expect(shown("## Plan\n\n- one\n- two")).toBe("Plan - one - two");
    expect(shown("| Mover | Price |\n| --- | ---: |\n| Bay | $900 |")).toBe("Mover Price Bay $900");
    expect(shown(`**${"long ".repeat(30)}**`)).toMatch(/^long long.*…$/);
    expect(shown(`See [the plan](https://example.com/${"x".repeat(80)})`)).toBe("See the plan");
  });
  it("leaves plain text alone, and what is in code to the letter", () => {
    for (const text of ["2 * 3 * 4 = 24", "snake_case_name and other_name", "Settings > General", "issue #733 and C # too", "a | b", "[1, 2, 3]", "~/notes and ~/work"]) expect(shown(text)).toBe(text);
    expect(shown("Use `a*b*c` and `__init__`")).toBe("Use a*b*c and __init__");
    expect(shown("```\nnpm test\n```")).toBe("npm test");
  });
  it("takes bars out of a table only, one with its row of dashes", () => {
    for (const text of ["|x| <= 5", "| a or b", "|x| - |y| <= |x - y|", "a || b"]) expect(shown(text)).toBe(text);
    expect(shown("Prices:\n\n| Mover | Price |\n| --- | --- |\n| `a|b` | **$900** |")).toBe("Prices: Mover Price a|b $900");
    expect(shown("| Mover | Price | Weeks to wait from now |\n| --- | --- | --- |\n| Bay | $900 | 2 |")).toMatch(/^Mover Price Weeks to wait from now ?…?$/);
  });
  it("a link is its text whatever its address holds, cut or not", () => {
    expect(shown("See [docs](https://en.wikipedia.org/wiki/Foo_(bar)) first")).toBe("See docs first");
    expect(shown('[docs](/p "The (long) title"), ![a map](/m.png)')).toBe("docs, a map");
    expect(shown(`[docs](https://en.wikipedia.org/wiki/${"x".repeat(30)}_(bar))`)).toBe("docs");
    expect(shown(`[docs](https://en.wikipedia.org/wiki/Foo_(${"x".repeat(40)}))`)).toBe("docs");
  });
  it("keeps what markdown would show or drop unseen: a numbered item's number, an escaped mark, a tag", () => {
    expect(shown("1. Book the van\n2. Pack")).toBe("1. Book the van 2. Pack");
    expect(shown("\\*not bold\\* and a <b> tag")).toBe("*not bold* and a <b> tag");
    expect(shown("---")).toBe("---");
  });
  it("a fence cut before its end keeps the first word of its code, and still loses its language", () => {
    const command = `npm install ${"some-long-package ".repeat(6)}`;
    expect(shown(`\`\`\`\n${command}\n\`\`\``)).toMatch(/^npm install some-long-package/);
    expect(shown(`\`\`\`bash\n${command}\n\`\`\``)).toMatch(/^npm install some-long-package/);
  });
  it("matching still goes by the excerpt as it was sent", () => {
    const quoted = msg("1", "assistant", "Run **`npm test`** first");
    const { reply } = parseReply(`${formatReplyContextMarker(quoted.content)} ok`);
    expect(findQuoted([quoted, msg("2", "user", "ok")], 1, reply!)?.id).toBe("1");
  });
});

describe("reply context", () => {
  it("parses an excerpt cut with an ellipsis and keeps only the real reply as the body", () => {
    expect(parseReply('[replying to: "Picked up the stale #383 and split it into 3 PRs,…"] nice!!')).toEqual({
      reply: { verb: "replying", excerpt: "Picked up the stale #383 and split it into 3 PRs,…", truncated: true }, body: "nice!!" });
  });
  it("English, quotes inside, fullwidth delimiters restored", () => {
    expect(parseReply('[replying to: "he said "ok" ［see #1］"] Sounds good')).toEqual({
      reply: { verb: "replying", excerpt: 'he said "ok" [see #1]', truncated: false }, body: "Sounds good" });
  });
  it("no excerpt, reactions, other markers first, and no prefix", () => {
    expect(parseReply("[replying to an earlier message] yes").reply).toEqual({ verb: "replying", excerpt: null, truncated: false });
    expect(parseReply('[reacting to: "lunch?"] ❤️').reply!.verb).toBe("reacting");
    expect(parseReply('[via satellite] [replying to: "where"] here')).toEqual({
      reply: { verb: "replying", excerpt: "where", truncated: false }, body: "[via satellite] here" });
    expect(parseReply("just text [replying to: \"x\"]")).toEqual({ body: "just text [replying to: \"x\"]" });
  });
  it("finds the quoted message: exact for a whole excerpt, prefix for a cut one, nearest earlier in time", () => {
    const messages = [
      { id: "1", timestamp: 1, content: "Picked up the stale #383 and split it into 3 PRs, the first is merged" },
      { id: "2", timestamp: 2, content: "Other\nthing" },
      { id: "3", timestamp: 3, content: "Picked up the stale #383 and split it into 3 PRs, second draft" },
      { id: "4", timestamp: 4, content: '[replying to: "Picked up the stale #383 and split it into 3 PRs,…"] nice!!' },
      { id: "5", timestamp: 5, content: "lunch?" },
      { id: "6", timestamp: 6, content: "lunch? at noon" },
      { id: "7", timestamp: 7, content: '[replying to: "lunch?"] sure' },
    ];
    const cut = parseReply(messages[3].content).reply!;
    expect(findQuoted(messages, 3, cut)?.id).toBe("3");
    expect(findQuoted(messages, 1, cut)?.id).toBe("1");
    expect(findQuoted(messages, 0, cut)).toBeUndefined();
    // A whole excerpt must match exactly: "lunch? at noon" is not "lunch?".
    expect(findQuoted(messages, 6, parseReply(messages[6].content).reply!)?.id).toBe("5");
    // Never a message later in time than the reply, whatever the order.
    const shuffled = [{ id: "late", timestamp: 99, content: "lunch?" }, { id: "r", timestamp: 10, content: '[replying to: "lunch?"] ok' }];
    expect(findQuoted(shuffled, 1, parseReply(shuffled[1].content).reply!)).toBeUndefined();
    expect(findQuoted(messages, 3, { verb: "replying", excerpt: "nothing like this", truncated: false })).toBeUndefined();
    // An original that itself ends in "…": the exact match wins over a longer message with that prefix.
    const ellipsis = [{ id: "a", timestamp: 1, content: "wait…" }, { id: "b", timestamp: 2, content: "wait for me" }, { id: "c", timestamp: 3, content: '[replying to: "wait…"] ok' }];
    expect(findQuoted(ellipsis, 2, parseReply(ellipsis[2].content).reply!)?.id).toBe("a");
    // An excerpt at the marker's 60-character limit may be a cut even without "…".
    const long = "x".repeat(60);
    expect(parseReply(`[replying to: "${long}"] ok`).reply!.truncated).toBe(true);
    expect(findQuoted(messages, 3, { verb: "replying", excerpt: null, truncated: false })).toBeUndefined();
  });
});

describe("send markers (proactive-send.ts) in the web chat", () => {
  it("a direct send's [proactive] marker becomes a label, never text", () => {
    const { sent, body } = parseSendMarker("assistant", "[proactive] Restarted, you can carry on");
    expect(body).toBe("Restarted, you can carry on");
    expect(sent && sendMarkerLabel(sent)).toBe("Sent proactively");
  });
  it("a send from a summoning main session names it", () => {
    const { sent, body } = parseSendMarker("assistant", "[via dm:claw (summoned)] On my way.");
    expect(body).toBe("On my way.");
    expect(sent && sendMarkerLabel(sent)).toBe("Sent from dm:claw");
  });
  it("leaves the user's words, other markers, and a marker not at the front alone", () => {
    expect(parseSendMarker("user", "[proactive] hi")).toEqual({ body: "[proactive] hi" });
    expect(parseSendMarker("assistant", "I wrote [proactive] in passing")).toEqual({ body: "I wrote [proactive] in passing" });
    expect(parseSendMarker("assistant", "[delivery failed] a photo")).toEqual({ body: "[delivery failed] a photo" });
    expect(parseReply(parseSendMarker("assistant", "[proactive] multi\nline").body).body).toBe("multi\nline");
  });
  it("a reply quoting a message Tomo sent on its own finds it", () => {
    const messages = [
      { id: "a1", content: "[proactive] The build is green.", timestamp: 1 },
      { id: "u1", content: '[replying to: "The build is green."] thanks', timestamp: 2 },
    ];
    expect(findQuoted(messages, 1, parseReply(messages[1].content).reply!)?.id).toBe("a1");
  });
});

describe("tapback records", () => {
  it("reads both forms the channels write, and nothing else", () => {
    expect(parseTapback(formatReactionMarker("love", "pizza tonight?"))).toEqual({
      reaction: expect.objectContaining({ kind: "love", emoji: "❤️" }), reply: { verb: "reacting", excerpt: "pizza tonight?", truncated: false } });
    expect(parseTapback(formatReactionMarker("like"))).toEqual({ reaction: expect.objectContaining({ kind: "like" }) });
    expect(parseTapback("[tapback: love] and more")).toBeUndefined();
    expect(parseTapback('[replying to: "x"] [tapback: love]')).toBeUndefined();
    expect(parseTapback("just text")).toBeUndefined();
  });
  it("a custom emoji tapback (iMessage) is shown as it is", () => {
    expect(parseTapback(formatReactionMarker("🔥", "hi"))!.reaction).toEqual({ emoji: "🔥", label: "🔥", verb: "reacted to" });
    expect(reactionKind("Emphasis").kind).toBe("emphasize");
  });
});

describe("what a reply quotes", () => {
  it("drops tomo's markers, thinking and picture tags; Copy keeps line breaks", () => {
    expect(quotableText("user", '[replying to: "x"] [Sent an image, saved to: /a/b.png] look  at\nthis')).toBe("look at this");
    expect(quotableText("assistant", "[proactive] 💭 musing\nHere you go\nMEDIA:/tmp/a.png")).toBe("Here you go");
    expect(messageText("assistant", "One\n\nTwo")).toBe("One\n\nTwo");
    expect(Array.from(quoteFor({ role: "user", content: "x".repeat(3000) }))).toHaveLength(2000);
  });
  it("only the channels' own markers are stripped; a message that starts with brackets keeps them", () => {
    expect(quotableText("assistant", "[Documentation](https://example.com) explains it.")).toBe("[Documentation](https://example.com) explains it.");
    expect(quotableText("user", "[1, 2, 3]")).toBe("[1, 2, 3]");
    expect(quotableText("user", "[via satellite — sender off-grid, text-only, keep it short] [Sent a Telegram sticker: file_id=x] hi")).toBe("hi");
    expect(quotableText("user", "[Sent 2 files: a.md (text/markdown, 1 KB) saved to /x] [notes] here")).toBe("[notes] here");
  });
  it("a quote fits the server's limit in UTF-16 units and never splits an emoji", () => {
    const quote = quoteFor({ role: "user", content: "🙂".repeat(1500) });
    expect(quote.length).toBeLessThanOrEqual(2000);
    expect(Array.from(quote)).toHaveLength(1000);
    const odd = quoteFor({ role: "user", content: `x${"🙂".repeat(1500)}` });
    expect(odd.length).toBe(1999);
    expect(messageInputSchema.safeParse({ requestId: "00000000-0000-4000-8000-000000000000", text: "", reply: { text: odd, reaction: "like" } }).success).toBe(true);
  });
  it("a reply sent from this page finds its original again, also one with an attachment marker", () => {
    const messages = [
      msg("1", "user", "[Sent an image, saved to: /a/b.png] the new desk"),
      msg("2", "assistant", "Looks great — the walnut really works with the lamp, and the cable tray is tidy"),
    ];
    for (const original of messages) {
      const marker = formatReplyContextMarker(quoteFor(original));
      const reply = msg("3", "user", `${marker} thanks`);
      const context = parseTapback(`${marker.replace("[replying to", "[reacting to")} [tapback: like]`)!.reply!;
      expect(findQuoted([...messages, reply], 2, context)?.id).toBe(original.id);
    }
  });
});

it("normalizes each message only once across many quotes and a prepend", () => {
  let reads = 0;
  const history = Array.from({ length: 500 }, (_, i) => ({
    id: String(i), timestamp: i, get content() { reads++; return `answer ${i}`; },
  }));
  const quote = (i: number) => ({ verb: "replying" as const, excerpt: `answer ${i}`, truncated: false });
  for (let i = 1; i < history.length; i++) expect(findQuoted(history, i, quote(i - 1))).toBe(history[i - 1]);
  const before = reads;
  expect(findQuoted([{ id: "old", timestamp: -1, content: "answer -1" }, ...history], 1, quote(-1))?.id).toBe("old");
  expect(reads).toBe(before);
  expect(reads).toBeLessThanOrEqual(history.length * 2);
});

it("finds a summoned group's line by the words it shows, without the head", () => {
  const messages = [
    { id: "q", timestamp: 1, content: '[group "Crew"] Kevin: liner?', group: { text: "liner?" } },
    { id: "r", timestamp: 2, content: '[group "Crew"] claw: [replying to: "liner?"] lunch and dinner', group: { text: '[replying to: "liner?"] lunch and dinner' } },
  ];
  expect(findQuoted(messages, 1, parseReply(messages[1].group.text).reply!)?.id).toBe("q");
  // The recorded text still matches too (a quote taken from it before).
  expect(findQuoted(messages, 1, { verb: "replying", excerpt: '[group "Crew"] Kevin: liner?', truncated: false })?.id).toBe("q");
});
