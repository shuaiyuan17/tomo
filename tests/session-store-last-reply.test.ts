import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/sessions/store.js";
import { showsAsReply } from "../src/sessions/store-support.js";
import { spaceSessionKey } from "../src/sessions/keys.js";
import { SpaceStore } from "../src/spaces/store.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";

// `lastReplyAt`: when Tomo last said something a conversation's history shows. Kept with the
// registry entry by the store, read by the catalog (GET /api/v1/sessions) on every card.

let root: string;
let dirs: { sessionsDir: string; sdkSessionsDir: string; tomoHome: string };
let store: SessionStore;
const OWNER = "dm:owner";
const GROUP = "telegram:-100";
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
const T = Date.UTC(2026, 8, 1);
const stats = { costUsd: 0, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 10, contextMax: 100 };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-last-reply-"));
  dirs = { sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sessions", "sdk-sessions"), tomoHome: join(root, "home") };
  mkdirSync(dirs.tomoHome, { recursive: true });
  store = makeSessionStore(dirs.sessionsDir);
  store.setSdkSessionId(OWNER, "sdk-owner");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const entry = (key: string, from: SessionStore = store) => from.getEntry(key);
const said = (key: string, content: string, timestamp: number, extra: object = {}) =>
  store.append(key, { role: "assistant", content, channel: "telegram", timestamp, ...extra });
const cards = () => new WebData({ ...dirs, owner }).catalog().sessions;
const card = (key: string) => cards().find((s) => s.id === webSessionId(key));

describe("lastReplyAt in the session registry", () => {
  it("moves when a message of Tomo's is recorded, and not for the owner's own", () => {
    expect(entry(OWNER)).not.toHaveProperty("lastReplyAt");
    store.append(OWNER, { role: "user", content: "hello", channel: "telegram", timestamp: T });
    expect(entry(OWNER)).not.toHaveProperty("lastReplyAt");
    said(OWNER, "Hello back.", T + 1000);
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 1000);
    store.append(OWNER, { role: "user", content: "and again", channel: "web", timestamp: T + 2000 });
    store.append(OWNER, { role: "tool_summary", content: "Read a file", channel: "telegram", timestamp: T + 2500 });
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 1000);
  });

  it("stays put for a turn that said nothing, while lastActiveAt moves", () => {
    said(OWNER, "A real reply.", T);
    const activeBefore = entry(OWNER)!.lastActiveAt;
    for (const silent of ["NO_REPLY", "  no_reply \n", "Tidied the notes, nothing to tell.\nNO_REPLY\n", "", "  \n"]) {
      said(OWNER, silent, Date.now() + 60_000);
      store.updateStats(OWNER, stats);
    }
    expect(entry(OWNER)?.lastReplyAt).toBe(T);
    expect(entry(OWNER)!.lastActiveAt).toBeGreaterThanOrEqual(activeBefore);
    expect(entry(OWNER)!.stats.totalQueries).toBe(5);
    // Only a closing bare line is silence: a reply that mentions the token is a reply.
    said(OWNER, "It answered NO_REPLY, so nothing went out.", T + 5000);
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 5000);
    expect([showsAsReply("NO_REPLY"), showsAsReply("words\n\nNO_REPLY\n"), showsAsReply("NO_REPLY\nwords"), showsAsReply("[proactive] a notice")])
      .toEqual([false, false, true, true]);
  });

  it("stays put for what somebody else left on a project's page: the main conversation, or another project", () => {
    const project = spaceSessionKey("c1");
    store.setSdkSessionId(project, "sdk-project");
    said(project, "Compare the venues.", T + 1000, { fromMain: true });
    said(project, "The hall is free.", T + 2000, { fromProject: { id: "c2", title: "Garden" } });
    expect(entry(project)).not.toHaveProperty("lastReplyAt");
    said(project, "The mill is the cheapest.", T + 3000);
    said(project, "[proactive] The scan failed.", T + 4000);
    said(project, "And the deposit?", T + 5000, { fromMain: true });
    expect(entry(project)?.lastReplyAt).toBe(T + 4000);
  });

  it("takes the time of the record's last block, as a history page gives it, else the record's own", () => {
    const content = "First block\nSecond block";
    said(OWNER, content, T + 9000, { said: [{ start: 0, at: T + 1000 }, { start: content.indexOf("Second"), at: T + 4000 }] });
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 4000);
    // Block times that do not fit the record are not used (readSaid): the record's timestamp is what a page shows.
    said(OWNER, "Third", T + 20_000, { said: [{ start: 0, at: T + 99_000 }] });
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 20_000);
  });

  it("only moves forward, and a block noted as it is shown is not moved again by its record", () => {
    store.noteReply(OWNER, T + 4000);
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 4000);
    said(OWNER, "The block", T + 9000, { said: [{ start: 0, at: T + 4000 }] });
    store.noteReply(OWNER, T + 1000);
    store.noteReply(OWNER, Number.NaN);
    expect(entry(OWNER)?.lastReplyAt).toBe(T + 4000);
  });

  it("keeps conversations apart, and makes no entry for a key the registry does not hold", () => {
    store.setSdkSessionId(GROUP, "sdk-group");
    const space = spaceSessionKey("c1");
    store.setSdkSessionId(space, "sdk-space");
    said(space, "In the space.", T + 3000);
    expect([entry(OWNER)?.lastReplyAt, entry(GROUP)?.lastReplyAt, entry(space)?.lastReplyAt]).toEqual([undefined, undefined, T + 3000]);
    said(OWNER, "To the owner.", T + 7000);
    expect([entry(OWNER)?.lastReplyAt, entry(GROUP)?.lastReplyAt, entry(space)?.lastReplyAt]).toEqual([T + 7000, undefined, T + 3000]);
    said("telegram:-200", "A notice before any turn.", T);
    store.noteReply("telegram:-300", T);
    expect(store.listActiveEntries().map((e) => e.channelKey).sort()).toEqual([OWNER, space, GROUP].sort());
    // Said before the registry held the key (a new conversation's first words): its first entry starts from it.
    store.setSdkSessionId("telegram:-200", "sdk-late");
    expect(entry("telegram:-200")?.lastReplyAt).toBe(T);
  });

  it("survives a reload of the registry, and goes on with the key when its link changes", () => {
    said(OWNER, "Before the restart.", T + 1000);
    const reloaded = makeSessionStore(dirs.sessionsDir);
    expect(entry(OWNER, reloaded)?.lastReplyAt).toBe(T + 1000);
    expect(SessionStore.readSnapshot(dirs.sessionsDir, dirs.sdkSessionsDir).find((e) => e.channelKey === OWNER)?.lastReplyAt).toBe(T + 1000);

    // A new link (a rotated or replaced session): the history the conversation shows is the same one.
    reloaded.setSdkSessionId(OWNER, "sdk-owner-2");
    expect(entry(OWNER, reloaded)).toMatchObject({ sdkSessionId: "sdk-owner-2", lastReplyAt: T + 1000 });
    // A retired SDK session leaves a stub; /new leaves no active entry until the next link.
    reloaded.retireSdkSessionId(OWNER);
    expect(entry(OWNER, reloaded)).toMatchObject({ sdkSessionId: "", lastReplyAt: T + 1000 });
    reloaded.clearSdkSessionId(OWNER);
    reloaded.setSdkSessionId(OWNER, "sdk-owner-3");
    expect(entry(OWNER, makeSessionStore(dirs.sessionsDir))).toMatchObject({ sdkSessionId: "sdk-owner-3", lastReplyAt: T + 1000 });
  });

  it("reads a registry written before the field existed, and ignores a value that is no time", () => {
    const file = SessionStore.registryFile(dirs.sessionsDir);
    const registry = JSON.parse(readFileSync(file, "utf8")) as { sessions: Array<Record<string, unknown>> };
    expect(registry.sessions.every((e) => !("lastReplyAt" in e))).toBe(true);
    expect(card(OWNER)).toMatchObject({ lastReplyAt: null });
    registry.sessions[0]!.lastReplyAt = "yesterday";
    writeFileSync(file, JSON.stringify(registry));
    expect(card(OWNER)).toMatchObject({ lastReplyAt: null });
    makeSessionStore(dirs.sessionsDir).append(OWNER, { role: "assistant", content: "Now it is known.", channel: "web", timestamp: T });
    expect(card(OWNER)).toMatchObject({ lastReplyAt: T });
  });
});

describe("lastReplyAt on the catalog's cards", () => {
  it("is on every card: the owner's conversation, a group and a space, each with its own time, null where nothing was said", () => {
    store.setSdkSessionId(GROUP, "sdk-group");
    store.setChatTitle(GROUP, "Book club");
    const spaces = new SpaceStore(dirs.tomoHome);
    const talked = spaceSessionKey(spaces.create("Drafts").id);
    const fresh = spaceSessionKey(spaces.create("Not opened yet").id);
    store.setSdkSessionId(talked, "sdk-space");
    said(OWNER, "To the owner.", T + 1000);
    said(talked, "In the space.", T + 2000);

    const all = cards();
    expect(all.map((s) => s.kind).sort()).toEqual(["dm", "group", "space", "space"]);
    for (const shown of all) expect(shown).toHaveProperty("lastReplyAt");
    expect([card(OWNER)?.lastReplyAt, card(GROUP)?.lastReplyAt, card(talked)?.lastReplyAt]).toEqual([T + 1000, null, T + 2000]);
    // A space the registry does not hold yet: the key is there, and null.
    expect(store.getEntry(fresh)).toBeUndefined();
    expect(card(fresh)).toMatchObject({ kind: "space", lastActiveAt: null, lastReplyAt: null });

    said(GROUP, "In the group.", T + 3000);
    store.append(OWNER, { role: "user", content: "the owner writes", channel: "web", timestamp: T + 4000 });
    expect([card(OWNER)?.lastReplyAt, card(GROUP)?.lastReplyAt, card(talked)?.lastReplyAt]).toEqual([T + 1000, T + 3000, T + 2000]);
  });

  it("is null on the owner's card while the registry holds no entry for the owner", () => {
    store.clearSdkSessionId(OWNER);
    expect(new WebData({ ...dirs, owner }).catalog().sessions).toEqual([expect.objectContaining({ kind: "dm", lastActiveAt: null, lastReplyAt: null })]);
  });
});
