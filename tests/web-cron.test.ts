import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { closeCronStoreConnections, CronStore } from "../src/cron/store.js";
import { WebCron } from "../src/web/inspection.js";
import { webSessionId } from "../src/web/owner.js";
import { breakStore, repairStore } from "./helpers/cron.js";
import { WebData } from "../src/web/data.js";
import { WebChannel } from "../src/channels/web.js";
import { SessionStore } from "../src/sessions/store.js";
import type { WebCronJob } from "../src/web/protocol.js";
import { channelRpc, startWebService, type WebService } from "./helpers/web-http.js";

/** The Study's Cron tab: WebCron (src/web/inspection.ts) reads and changes the store, and the PATCH / DELETE routes reach it. */
let root: string;
let path: string;
let store: CronStore;
let web: WebCron;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-web-cron-")));
  path = join(root, "data", "tomo.db");
  store = new CronStore(path);
  web = new WebCron(path);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("WebCron.list", () => {
  it("lists a job's intent and run state", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 60_000 }, message: "Review the test note", sessionKey: "dm:owner" });
    expect((await web.list()).jobs).toEqual([expect.objectContaining({ id: job.id, name: "Example task", message: "Review the test note",
      sessionKey: "dm:owner", scheduleLabel: "every 1m", enabled: true, lastStatus: null })]);
  });
  it("names the job's session by its web id, so the page can show the conversation's title", async () => {
    store.add({ name: "Group job", schedule: { kind: "every", everyMs: 60_000 }, message: "m", sessionKey: "telegram:-2" });
    expect((await web.list()).jobs[0].sessionId).toBe(webSessionId("telegram:-2"));
  });
  it("reports an unreadable store as unavailable, not as no jobs", async () => {
    breakStore(path);
    await expect(web.list()).rejects.toMatchObject({ status: 503, code: "cron_unavailable" });
    breakStore(path, JSON.stringify({ jobs: [null] }));
    await expect(web.list()).rejects.toMatchObject({ code: "cron_unavailable" });
  });
  it("reports a damaged database as unavailable", async () => {
    const damaged = join(root, "damaged", "data", "tomo.db");
    mkdirSync(dirname(damaged), { recursive: true });
    writeFileSync(damaged, "not a database, but not empty either ".repeat(200));
    await expect(new WebCron(damaged).list()).rejects.toMatchObject({ status: 503, code: "cron_unavailable" });
  });
  it("reads a new store as no jobs, and has no path of its own", async () => {
    expect(await new WebCron(join(root, "absent", "data", "tomo.db")).list()).toEqual({ jobs: [] });
    await expect(new WebCron(undefined).list()).rejects.toMatchObject({ code: "cron_unavailable" });
  });
});

describe("WebCron.change", () => {
  it("pauses, resumes and deletes a job it was shown, through the store", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 60_000 }, message: "Review the test note", sessionKey: "dm:owner" });
    await web.change(job.id, (await web.list()).jobs[0].revision, false);
    expect(new CronStore(path).get(job.id)).toMatchObject({ enabled: false, nextRunAt: null });
    await web.change(job.id, (await web.list()).jobs[0].revision, true);
    expect(new CronStore(path).get(job.id)).toMatchObject({ enabled: true });
    await web.change(job.id, (await web.list()).jobs[0].revision);
    expect(new CronStore(path).list()).toEqual([]);
  });

  it("refuses a confirmation for a job whose intent changed since review", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 60_000 }, message: "Review the test note", sessionKey: "dm:owner" });
    const reviewed = (await web.list()).jobs[0].revision;
    store.setEnabled(job.id, false);
    await expect(web.change(job.id, reviewed, true)).rejects.toThrow("cron_changed");
    await expect(web.change(job.id, reviewed)).rejects.toThrow("cron_changed");
    expect(new CronStore(path).get(job.id)).toBeDefined();
  });

  it("lets a confirmed pause / delete survive scheduler bookkeeping in between", async () => {
    const job = store.add({ name: "Frequent task", schedule: { kind: "every", everyMs: 30_000 }, message: "Example", sessionKey: "dm:owner" });
    const revision = (await web.list()).jobs[0].revision;
    store.markStarted(job.id); store.markRun(job.id, "ok"); store.markStarted(job.id);
    await expect(web.change(job.id, revision, false)).resolves.toEqual({ ok: true });
    expect((await web.list()).jobs[0]).toMatchObject({ enabled: false, lastStatus: "ok" });
    const paused = (await web.list()).jobs[0].revision;
    store.markRun(job.id, "error");
    await expect(web.change(job.id, paused)).resolves.toEqual({ ok: true });
    expect((await web.list()).jobs).toEqual([]);
  });

  it("refuses to change a store it would refuse to read", async () => {
    const job = store.add({ name: "x", schedule: { kind: "every", everyMs: 60_000 }, message: "x", sessionKey: "dm:owner" });
    const revision = (await web.list()).jobs[0].revision;
    breakStore(path);
    await expect(web.change(job.id, revision, false)).rejects.toMatchObject({ code: "cron_unavailable" });
    repairStore(path);
    expect(new CronStore(path).get(job.id)?.enabled).toBe(true);
  });

  it("reports a missing job and an unschedulable resume distinctly", async () => {
    await expect(web.change("missing", "0".repeat(64))).rejects.toThrow("job_not_found");
    const job = store.add({ name: "Past", schedule: { kind: "cron", expr: "0 0 30 2 *" }, message: "x", sessionKey: "dm:owner" });
    store.setEnabled(job.id, false);
    await expect(web.change(job.id, (await web.list()).jobs[0].revision, true)).rejects.toThrow("unschedulable");
  });
});

describe("cron mutations over HTTP", () => {
  let service: WebService;
  let channel: WebChannel;
  let jobId: string;
  const job = async (): Promise<WebCronJob> => (await service.get("/api/v1/cron")).json<{ jobs: WebCronJob[] }>().jobs[0];
  const send = async (method: string, p: string, body: unknown) => {
    const response = await service.send(method, "/api/v1" + p, body);
    return { status: response.status, value: response.json() };
  };
  beforeEach(async () => {
    writeFileSync(join(root, "index.html"), "<!doctype html>");
    jobId = store.add({ name: "Morning briefing", schedule: { kind: "every", everyMs: 3_600_000 }, message: "Summarise", sessionKey: "dm:owner" }).id;
    const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
    const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
    new SessionStore(sessionsDir, 20, sdkSessionsDir).touchSession("dm:owner");
    channel = new WebChannel(owner); channel.onMessage(async () => true);
    service = await startWebService({ assetsDir: root, data: new WebData({ cronDbPath: path, sessionsDir, sdkSessionsDir, owner }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
  });
  afterEach(async () => { await service?.close(); await channel?.stop(); });

  it("requires an explicit confirmation, and enabled on a PATCH only", async () => {
    // Origin, cookie, CSRF, JSON and the epoch are rows of web-http.test.ts's write-gate table.
    const { revision } = await job();
    const body = { revision, confirm: true, enabled: false };
    expect((await send("PATCH", `/cron/${jobId}`, { revision, enabled: false })).status).toBe(400);
    expect((await send("PATCH", `/cron/${jobId}`, { revision, confirm: true })).status).toBe(400);
    expect((await send("DELETE", `/cron/${jobId}`, body)).status).toBe(400);
    expect((await job()).enabled).toBe(true);
  });

  it("pauses and deletes with a reviewed revision, and refuses a stale one", async () => {
    const reviewed = (await job()).revision;
    expect(await send("PATCH", `/cron/${jobId}`, { revision: reviewed, confirm: true, enabled: false })).toEqual({ status: 200, value: { ok: true } });
    expect((await job()).enabled).toBe(false);
    expect((await send("DELETE", `/cron/${jobId}`, { revision: reviewed, confirm: true })).value).toEqual({ error: "cron_changed" });
    expect((await send("DELETE", `/cron/${jobId}`, { revision: (await job()).revision, confirm: true })).status).toBe(200);
    expect((await service.get("/api/v1/cron")).json<{ jobs: unknown[] }>().jobs).toEqual([]);
  });
});

describe("WebCron.edit and create", () => {
  const ownerKey = () => "dm:owner";
  const reviewed = async (id: string) => (await new WebCron(path, ownerKey).list()).jobs.find((job) => job.id === id)!.revision;

  it("renames, rewords and reschedules a job through the store, and moves its next run to the new schedule", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 3_600_000 }, message: "Review the test note", sessionKey: "telegram:-2" });
    const before = Date.now();
    const { job: edited } = await new WebCron(path, ownerKey).edit(job.id, await reviewed(job.id), { name: "Renamed", message: "New words", schedule: { kind: "every", everyMs: 600_000 } });
    expect(edited).toMatchObject({ name: "Renamed", message: "New words", schedule: { kind: "every", everyMs: 600_000 }, sessionKey: "telegram:-2", enabled: true, deleteAfterRun: false });
    const stored = new CronStore(path).get(job.id)!;
    expect(stored.nextRunAt).toBeGreaterThanOrEqual(before + 600_000);
    expect(stored.nextRunAt).toBeLessThan(before + 3_600_000);
  });

  it("gives a schedule of another kind that kind's lifecycle, and keeps a paused job paused", async () => {
    const job = store.add({ name: "Weekly", schedule: { kind: "cron", expr: "0 9 * * 1" }, message: "m", sessionKey: "dm:owner" });
    const local = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16);
    await new WebCron(path, ownerKey).edit(job.id, await reviewed(job.id), { schedule: { kind: "at", local, tz: "UTC" } });
    expect(new CronStore(path).get(job.id)).toMatchObject({ schedule: { kind: "at", at: `${local}:00.000Z` }, deleteAfterRun: true, enabled: true });
    store.setEnabled(job.id, false);
    await new WebCron(path, ownerKey).edit(job.id, await reviewed(job.id), { schedule: { kind: "cron", expr: "30 8 * * *", tz: "Asia/Tokyo" } });
    expect(new CronStore(path).get(job.id)).toMatchObject({ schedule: { kind: "cron", expr: "30 8 * * *", tz: "Asia/Tokyo" }, deleteAfterRun: false, enabled: false, nextRunAt: null });
  });

  it("refuses a stale revision, a missing job, a time that has passed and an expression the scheduler cannot read, writing nothing", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:owner" });
    const cron = new WebCron(path, ownerKey);
    const revision = await reviewed(job.id);
    await expect(cron.edit(job.id, "0".repeat(64), { name: "x" })).rejects.toMatchObject({ status: 409, code: "cron_changed" });
    await expect(cron.edit("missing", revision, { name: "x" })).rejects.toMatchObject({ status: 404, code: "job_not_found" });
    await expect(cron.edit(job.id, revision, { schedule: { kind: "at", local: "2020-01-01T09:00", tz: "UTC" } })).rejects.toMatchObject({ status: 422, code: "unschedulable" });
    await expect(cron.edit(job.id, revision, { schedule: { kind: "cron", expr: "0 9 * * 9" } })).rejects.toMatchObject({ status: 422, code: "invalid_schedule" });
    await expect(cron.edit(job.id, revision, { schedule: { kind: "cron", expr: "99 99 * * *" } })).rejects.toMatchObject({ status: 422, code: "invalid_schedule" });
    await expect(cron.edit(job.id, revision, { schedule: { kind: "every", everyMs: 1_000 } })).rejects.toMatchObject({ status: 422, code: "invalid_schedule" });
    expect(new CronStore(path).get(job.id)).toMatchObject({ name: "Example task", schedule: { kind: "every", everyMs: 3_600_000 } });
  });

  it("adds a job for the owner's own conversation, with its next run", async () => {
    const before = Date.now();
    const { job } = await new WebCron(path, ownerKey).create({ name: "Stretch", message: "Time to stretch", schedule: { kind: "every", everyMs: 1_800_000 } });
    expect(job).toMatchObject({ name: "Stretch", sessionKey: "dm:owner", enabled: true, deleteAfterRun: false });
    expect(job.nextRunAt).toBeGreaterThanOrEqual(before + 1_800_000);
    expect(new CronStore(path).list()).toHaveLength(1);
  });

  it("places a date-time in the zone it was picked in, moving a time in a spring-forward gap to the first real minute", async () => {
    const cron = new WebCron(path, ownerKey);
    const { job } = await cron.create({ name: "Gap", message: "m", schedule: { kind: "at", local: "2027-03-14T02:30", tz: "America/Los_Angeles" } });
    expect(new CronStore(path).get(job.id)).toMatchObject({ schedule: { kind: "at", at: "2027-03-14T10:30:00.000Z" }, nextRunAt: Date.parse("2027-03-14T10:30:00Z") });
    const { job: tokyo } = await cron.create({ name: "Tokyo", message: "m", schedule: { kind: "at", local: "2027-07-01T09:00", tz: "Asia/Tokyo" } });
    expect(tokyo.nextRunAt).toBe(Date.parse("2027-07-01T00:00:00Z"));
    await expect(cron.create({ name: "No day", message: "m", schedule: { kind: "at", local: "2027-02-30T09:00", tz: "UTC" } })).rejects.toMatchObject({ status: 422, code: "invalid_schedule" });
  });

  it("pins a cron job with no zone to this machine's, as schedule_create does, new or changed to cron", async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const cron = new WebCron(path, ownerKey);
    const { job } = await cron.create({ name: "Daily", message: "m", schedule: { kind: "cron", expr: "0 9 * * *" } });
    expect(new CronStore(path).get(job.id)!.schedule).toEqual({ kind: "cron", expr: "0 9 * * *", tz: zone });
    const other = store.add({ name: "Hourly", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:owner" });
    await cron.edit(other.id, await reviewed(other.id), { schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(new CronStore(path).get(other.id)!.schedule).toEqual({ kind: "cron", expr: "0 18 * * *", tz: zone });
  });

  it("refuses a new schedule while the job is running, and still takes a new name", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:owner" });
    store.markStarted(job.id);
    const cron = new WebCron(path, ownerKey);
    await expect(cron.edit(job.id, await reviewed(job.id), { schedule: { kind: "every", everyMs: 600_000 } })).rejects.toMatchObject({ status: 409, code: "cron_running" });
    expect((await cron.edit(job.id, await reviewed(job.id), { name: "Renamed" })).job.name).toBe("Renamed");
    expect(new CronStore(path).get(job.id)!.schedule).toEqual({ kind: "every", everyMs: 3_600_000 });
  });

  it.skipIf(process.getuid?.() === 0)("adds nothing with no owner, a time that has passed, or a store it cannot write", async () => {
    const input = { name: "Stretch", message: "m", schedule: { kind: "every" as const, everyMs: 1_800_000 } };
    await expect(new WebCron(path, () => undefined).create(input)).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
    await expect(new WebCron(path, ownerKey).create({ ...input, schedule: { kind: "at", local: "2020-01-01T09:00", tz: "UTC" } })).rejects.toMatchObject({ status: 422, code: "unschedulable" });
    await expect(new WebCron(path, ownerKey).create({ ...input, schedule: { kind: "cron", expr: "99 99 * * *" } })).rejects.toMatchObject({ status: 422, code: "invalid_schedule" });
    expect(new CronStore(path).list()).toEqual([]);
    closeCronStoreConnections();
    chmodSync(path, 0o444);
    try {
      await expect(new WebCron(path, ownerKey).create(input)).rejects.toMatchObject({ status: 503, code: "cron_unavailable" });
    } finally { closeCronStoreConnections(); chmodSync(path, 0o644); }
    expect(new CronStore(path).list()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("reports an edit the store could not write, and leaves the job as it was", async () => {
    const job = store.add({ name: "Example task", schedule: { kind: "every", everyMs: 3_600_000 }, message: "m", sessionKey: "dm:owner" });
    const revision = await reviewed(job.id);
    closeCronStoreConnections();
    chmodSync(path, 0o444);
    try {
      await expect(new WebCron(path, ownerKey).edit(job.id, revision, { name: "Renamed" })).rejects.toMatchObject({ status: 503, code: "cron_unavailable" });
    } finally { closeCronStoreConnections(); chmodSync(path, 0o644); }
    expect(new CronStore(path).get(job.id)?.name).toBe("Example task");
  });
});

describe("cron edits over HTTP", () => {
  let service: WebService;
  let channel: WebChannel;
  let jobId: string;
  const job = async (): Promise<WebCronJob> => (await service.get("/api/v1/cron")).json<{ jobs: WebCronJob[] }>().jobs[0];
  const send = async (method: string, p: string, body: unknown) => {
    const response = await service.send(method, "/api/v1" + p, body);
    return { status: response.status, value: response.json<Record<string, unknown>>() };
  };
  beforeEach(async () => {
    writeFileSync(join(root, "index.html"), "<!doctype html>");
    jobId = store.add({ name: "Morning briefing", schedule: { kind: "every", everyMs: 3_600_000 }, message: "Summarise", sessionKey: "dm:owner" }).id;
    const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
    const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
    new SessionStore(sessionsDir, 20, sdkSessionsDir).touchSession("dm:owner");
    channel = new WebChannel(owner); channel.onMessage(async () => true);
    service = await startWebService({ assetsDir: root, data: new WebData({ cronDbPath: path, sessionsDir, sdkSessionsDir, owner }),
      subscribe: (fn) => channel.events.subscribe(fn), rpc: channelRpc(channel) });
  });
  afterEach(async () => { await service?.close(); await channel?.stop(); });

  it("edits a job with a reviewed revision, and the list shows it at once", async () => {
    const { revision } = await job();
    const answer = await send("PATCH", `/cron/${jobId}`, { revision, confirm: true, name: "Evening briefing", schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(answer.status).toBe(200);
    expect(answer.value).toMatchObject({ ok: true, job: { name: "Evening briefing", schedule: { kind: "cron", expr: "0 18 * * *" } } });
    const listed = await job();
    expect(listed).toMatchObject({ name: "Evening briefing", scheduleLabel: `0 18 * * * (${Intl.DateTimeFormat().resolvedOptions().timeZone})` });
    // The next 18:00 in the daemon's zone, not an hour from the old schedule.
    expect(new Date(listed.nextRunAt!).getHours()).toBe(18);
    expect(listed.nextRunAt! - Date.now()).toBeLessThanOrEqual(86_400_000);
  });

  it("adds a job for the owner's conversation", async () => {
    const answer = await send("POST", "/cron", { confirm: true, name: "Stretch", message: "Time to stretch\nand drink water", schedule: { kind: "every", everyMs: 1_800_000 } });
    expect(answer.status).toBe(200);
    const jobs = (await service.get("/api/v1/cron")).json<{ jobs: WebCronJob[] }>().jobs;
    expect(jobs.find((j) => j.name === "Stretch")).toMatchObject({ sessionKey: "dm:owner", message: "Time to stretch\nand drink water", enabled: true });
  });

  it.each([
    ["no field to change", { confirm: true }],
    ["no confirmation", { name: "x" }],
    ["an empty name", { confirm: true, name: "  " }],
    ["a name with a line break", { confirm: true, name: "a\nb" }],
    ["a name over 80 characters", { confirm: true, name: "x".repeat(81) }],
    ["a message of blanks", { confirm: true, message: " \n " }],
    ["a message over 4000 characters", { confirm: true, message: "x".repeat(4001) }],
    ["a message with a control character", { confirm: true, message: "a\u0007b" }],
    ["an unknown schedule kind", { confirm: true, schedule: { kind: "weekly" } }],
    ["a date-time that is not one", { confirm: true, schedule: { kind: "at", local: "tomorrow", tz: "UTC" } }],
    ["a date-time with no zone", { confirm: true, schedule: { kind: "at", local: "2030-01-01T09:00" } }],
    ["a date-time in a zone that does not exist", { confirm: true, schedule: { kind: "at", local: "2030-01-01T09:00", tz: "Mars/Olympus" } }],
    ["an interval that is not whole", { confirm: true, schedule: { kind: "every", everyMs: 1.5 } }],
    ["a cron expression of three fields", { confirm: true, schedule: { kind: "cron", expr: "0 9 *" } }],
    ["an unknown time zone", { confirm: true, schedule: { kind: "cron", expr: "0 9 * * *", tz: "Mars/Olympus" } }],
    ["the session it delivers to", { confirm: true, name: "x", sessionKey: "telegram:-1" }],
    ["pausing and editing at once", { confirm: true, name: "x", enabled: false }],
  ])("refuses %s, changing nothing", async (_name, fields) => {
    const before = await job();
    expect((await send("PATCH", `/cron/${jobId}`, { revision: before.revision, ...fields })).status).toBe(400);
    expect(await job()).toEqual(before);
  });

  it.each([
    ["no name", { confirm: true, message: "m", schedule: { kind: "every", everyMs: 60_000 } }],
    ["no schedule", { confirm: true, name: "n", message: "m" }],
    ["a session to deliver to", { confirm: true, name: "n", message: "m", schedule: { kind: "every", everyMs: 60_000 }, sessionKey: "telegram:-1" }],
  ])("adds nothing for %s", async (_name, body) => {
    expect((await send("POST", "/cron", body)).status).toBe(400);
    expect((await service.get("/api/v1/cron")).json<{ jobs: unknown[] }>().jobs).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("answers a schedule with no future run, and a store it cannot write, by name", async () => {
    const { revision } = await job();
    expect(await send("PATCH", `/cron/${jobId}`, { revision, confirm: true, schedule: { kind: "at", local: "2020-01-01T09:00", tz: "UTC" } })).toEqual({ status: 422, value: { error: "unschedulable" } });
    closeCronStoreConnections();
    chmodSync(path, 0o444);
    try {
      expect(await send("PATCH", `/cron/${jobId}`, { revision, confirm: true, name: "x" })).toEqual({ status: 503, value: { error: "cron_unavailable" } });
    } finally { closeCronStoreConnections(); chmodSync(path, 0o644); }
    expect((await job()).name).toBe("Morning briefing");
  });

  it("answers a cron expression the scheduler cannot read with invalid_schedule, adding nothing", async () => {
    expect(await send("POST", "/cron", { confirm: true, name: "n", message: "m", schedule: { kind: "cron", expr: "99 99 * * *" } })).toEqual({ status: 422, value: { error: "invalid_schedule" } });
    expect(await send("POST", "/cron", { confirm: true, name: "n", message: "m", schedule: { kind: "cron", expr: "0 9 * * 9" } })).toEqual({ status: 422, value: { error: "invalid_schedule" } });
    expect((await service.get("/api/v1/cron")).json<{ jobs: unknown[] }>().jobs).toHaveLength(1);
  });

  it("answers a new schedule for a running job with cron_running, changing nothing", async () => {
    const before = await job();
    new CronStore(path).markStarted(jobId);
    const running = await job();
    expect(await send("PATCH", `/cron/${jobId}`, { revision: running.revision, confirm: true, schedule: { kind: "every", everyMs: 600_000 } })).toEqual({ status: 409, value: { error: "cron_running" } });
    expect((await job()).schedule).toEqual(before.schedule);
  });
});
