import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runBackupCommand } from "./helpers/backup-cli.js";

/**
 * `tomo backup create` and `restore` end to end, for what the restore suite
 * (backup-restore.test.ts) does not cover: where the sessions leg goes, the
 * retention prune, and the "daemon is running" refusal.
 *
 * Hermetic. `HOME` is redirected in a hoisted block, before any module under
 * test is imported and therefore before `BACKUPS_DIR` (computed at module
 * load from `homedir()`) exists; `node:os`, `src/config.js` and the daemon PID
 * path are mocked to the same temp tree. Nothing here can touch the real
 * `~/Backups/tomo`, `~/.tomo`, or a running daemon. The mocked config keeps
 * local backups for `paths.retentionDays`.
 */
const paths = vi.hoisted(() => {
  const home = `/tmp/tomo-backup-commands-${process.pid}`;
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  const tomoHome = `${home}/.tomo`;
  return {
    home,
    originalHome,
    retentionDays: 7,
    backups: `${home}/Backups/tomo`,
    tomoHome,
    // Read lazily by the config mock, so each describe picks its install:
    // a SESSIONS_DIR outside `~/.tomo/data`, or the default inside it.
    sessionsDir: `${tomoHome}/data/sessions`,
    /** Absent unless a test writes it: the restore's daemon guard reads it. */
    pidFile: `${tomoHome}/tomo.pid`,
  };
});
const OVERRIDDEN_SESSIONS = `${paths.home}/elsewhere/sessions`;
const DEFAULT_SESSIONS = `${paths.tomoHome}/data/sessions`;

/** A look at (or a fault in) each rename the restore makes: null leaves `node:fs` as it is. */
const renames = vi.hoisted(() => ({ before: null as null | ((from: string, to: string) => void), afterCopy: null as null | ((to: string) => void), copies: [] as Array<{ to: string; options: unknown }> }));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    renames.before?.(String(from), String(to));
    actual.renameSync(from, to);
  };
  const cpSync: typeof actual.cpSync = (from, to, options) => {
    renames.copies.push({ to: String(to), options });
    actual.cpSync(from, to, options);
    renames.afterCopy?.(String(to));
  };
  return { ...actual, default: { ...actual, renameSync, cpSync }, renameSync, cpSync };
});

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => paths.home }, homedir: () => paths.home };
});

vi.mock("../src/config.js", () => ({
  config: {
    tomoHome: paths.tomoHome,
    workspaceDir: join(paths.tomoHome, "workspace"),
    get sessionsDir() { return paths.sessionsDir; },
    sdkSessionsDir: join(paths.tomoHome, "sdk-sessions"),
    dbPath: join(paths.tomoHome, "data", "tomo.db"),
    // The free-space refusal has its own tests (disk-guard.test.ts); off here so a full test disk cannot fail these.
    diskGuard: { enabled: false, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null },
    backup: { dir: null, error: null, retentionDays: paths.retentionDays },
  },
  CONFIG_PATH: join(paths.tomoHome, "config.json"),
}));

vi.mock("../src/runtime-paths.js", () => ({
  defaultRuntimePaths: {
    tomoHome: paths.tomoHome,
    pidFile: paths.pidFile,
    watchSocketPath: join(paths.tomoHome, "watch.sock"),
  },
}));

const { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } = await import("node:fs");
const { backupCommand, setPromptOutput, keepOpencodeData, opencodeRestoreLines } = await import("../src/cli/backup.js");
const { acquireOpencodeLock, installOpencodeRuntime, removeOpencodeRuntime } = await import("../src/runtime/opencode/install.js");
const { acquireMaintenanceLock } = await import("../src/db/lock.js");

const run = (argv: string[], answer?: Iterable<string> | AsyncIterable<string>) => runBackupCommand(backupCommand, setPromptOutput, argv, answer);

afterAll(() => {
  rmSync(paths.home, { recursive: true, force: true });
  if (paths.originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = paths.originalHome;
});

beforeEach(() => {
  rmSync(paths.home, { recursive: true, force: true });
  paths.sessionsDir = DEFAULT_SESSIONS;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A live install whose transcripts sit in `paths.sessionsDir`. */
function liveFixture(): void {
  mkdirSync(join(paths.tomoHome, "data", "cron"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":[]}');
  writeFileSync(join(paths.tomoHome, "config.json"), '{"channels":{}}');
  mkdirSync(join(paths.tomoHome, "workspace", "memory"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "workspace", "memory", "MEMORY.md"), "# memory");
  mkdirSync(paths.sessionsDir, { recursive: true });
  writeFileSync(join(paths.sessionsDir, "registry.json"), '{"version":1,"sessions":[]}');
  writeFileSync(join(paths.sessionsDir, "dm-owner.jsonl"), '{"text":"the only copy"}\n');
}

/** The backup directory name `create` would give a backup taken at `date`. */
function backupName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * `SESSIONS_DIR` moves the session registry and every transcript out of
 * `~/.tomo/data` (runtime-paths.ts). A backup of `data/` alone would print
 * "Backup complete" over an archive with no conversation history in it, and
 * the restore that came back empty would be the first anyone heard of it.
 */
describe("SESSIONS_DIR outside data/", () => {
  beforeEach(() => { paths.sessionsDir = OVERRIDDEN_SESSIONS; });

  it("create copies the sessions dir instead of reporting a complete backup without it", async () => {
    liveFixture();

    const { logs } = await run(["create"]);

    const names = readdirSync(paths.backups);
    expect(names).toHaveLength(1);
    const backup = join(paths.backups, names[0]);
    // The claim the command makes...
    expect(logs.join("\n")).toContain("Backup complete");
    // ...and the transcripts it makes it for.
    expect(readFileSync(join(backup, "sessions", "dm-owner.jsonl"), "utf-8")).toBe('{"text":"the only copy"}\n');
    expect(readFileSync(join(backup, "sessions", "registry.json"), "utf-8")).toContain("sessions");
    expect(logs.join("\n")).toContain("[ok] sessions/");
  });

  it("restore puts the transcripts back where this install keeps them", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];

    // Lose the live transcripts, exactly as a disk failure or a bad
    // SESSIONS_DIR edit would.
    rmSync(paths.sessionsDir, { recursive: true, force: true });

    const { logs } = await run(["restore", name]);

    expect(logs.join("\n")).toContain("Restore complete.");
    expect(readFileSync(join(paths.sessionsDir, "dm-owner.jsonl"), "utf-8")).toBe('{"text":"the only copy"}\n');
    expect(logs.join("\n")).toContain("[ok] sessions/");
  });
});

/**
 * Restoring a backup taken on a `SESSIONS_DIR` install onto one without the
 * override.
 *
 * `externalSessionsDir()` answers null when this install keeps its transcripts
 * inside `~/.tomo/data`. A restore that gated its `sessions/` leg on it would
 * drop the leg silently: "Restore complete." over a `sessions/` directory in
 * the backup that nobody read, and the conversation history gone with nothing
 * in the output to say so.
 */
describe("restore: backup has sessions/, this install has no SESSIONS_DIR", () => {
  const BACKUP_NAME = "2026-01-01_1200";

  /**
   * A backup written by an install whose `SESSIONS_DIR` pointed outside
   * `data/`: `data/` carries no transcripts, and the separate `sessions/` leg
   * carries all of them.
   */
  function backupFromOverriddenInstall(): void {
    const backup = join(paths.backups, BACKUP_NAME);
    mkdirSync(join(backup, "data", "cron"), { recursive: true });
    writeFileSync(join(backup, "data", "cron", "jobs.json"), '{"jobs":[]}');
    writeFileSync(join(backup, "config.json"), '{"channels":{}}');
    mkdirSync(join(backup, "sessions"), { recursive: true });
    writeFileSync(join(backup, "sessions", "registry.json"), '{"version":1,"sessions":[]}');
    writeFileSync(join(backup, "sessions", "dm-owner.jsonl"), '{"text":"the only copy"}\n');
  }

  /** The live install this restores onto: default paths, no transcripts left. */
  function liveDefaultInstall(): void {
    mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
    writeFileSync(join(paths.tomoHome, "config.json"), '{"channels":{}}');
  }

  it("restores the transcripts into the default sessions dir, alongside the rest, instead of dropping the leg", async () => {
    backupFromOverriddenInstall();
    liveDefaultInstall();

    const { logs, errors } = await run(["restore", BACKUP_NAME]);

    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Restore complete.");
    // What it claims is really there.
    expect(readFileSync(join(paths.sessionsDir, "dm-owner.jsonl"), "utf-8")).toBe('{"text":"the only copy"}\n');
    expect(readFileSync(join(paths.sessionsDir, "registry.json"), "utf-8")).toContain("sessions");
    expect(logs.join("\n")).toContain("[ok] sessions/");
    // ...and the rest of the restore is intact beside it.
    expect(logs.join("\n")).toContain("[ok] data/");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toBe('{"channels":{}}');
  });

  it("replaces transcripts already sitting in the default location", async () => {
    backupFromOverriddenInstall();
    liveDefaultInstall();
    mkdirSync(paths.sessionsDir, { recursive: true });
    writeFileSync(join(paths.sessionsDir, "dm-owner.jsonl"), '{"text":"stale"}\n');

    await run(["restore", BACKUP_NAME]);

    expect(readFileSync(join(paths.sessionsDir, "dm-owner.jsonl"), "utf-8")).toBe('{"text":"the only copy"}\n');
  });
});

describe("links at and inside the legs", () => {
  it("create copies a leg reached through a link, keeps the links inside as written and pulls in nothing they point at; restore puts them back as written, through no link", async () => {
    liveFixture();
    // data/ kept on another disk, reached through a link.
    const otherDisk = join(paths.home, "other-disk", "data");
    mkdirSync(join(paths.home, "other-disk"), { recursive: true });
    renameSync(join(paths.tomoHome, "data"), otherDisk);
    symlinkSync(otherDisk, join(paths.tomoHome, "data"));
    const secrets = join(paths.home, "secrets");
    mkdirSync(secrets);
    writeFileSync(join(secrets, "not-tomos.txt"), "outside ~/.tomo");
    symlinkSync(secrets, join(paths.tomoHome, "workspace", "outside"));
    symlinkSync("MEMORY.md", join(paths.tomoHome, "workspace", "memory", "today.md"));
    // config.json from a dotfiles checkout.
    const dotfile = join(paths.home, "dotfiles-config.json");
    renameSync(join(paths.tomoHome, "config.json"), dotfile);
    symlinkSync(dotfile, join(paths.tomoHome, "config.json"));

    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    const backup = join(paths.backups, name);
    expect(lstatSync(join(backup, "data")).isDirectory()).toBe(true);
    expect(lstatSync(join(backup, "config.json")).isFile()).toBe(true);
    expect(readFileSync(join(backup, "config.json"), "utf-8")).toBe('{"channels":{}}');
    expect(readFileSync(join(backup, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(readlinkSync(join(backup, "workspace", "memory", "today.md"))).toBe("MEMORY.md");
    expect(readlinkSync(join(backup, "workspace", "outside"))).toBe(secrets);
    expect(lstatSync(join(backup, "workspace", "outside")).isSymbolicLink()).toBe(true);
    // `find` does not follow links (a recursive readdir does).
    expect(spawnSync("find", [backup, "-name", "not-tomos.txt"], { encoding: "utf-8" }).stdout).toBe("");

    writeFileSync(join(otherDisk, "cron", "jobs.json"), '{"jobs":["newer"]}');
    expect((await run(["restore", name])).logs.join("\n")).toContain("Restore complete.");
    expect(readlinkSync(join(paths.tomoHome, "workspace", "memory", "today.md"))).toBe("MEMORY.md");
    expect(readFileSync(join(paths.tomoHome, "workspace", "memory", "today.md"), "utf-8")).toBe("# memory");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(readFileSync(join(otherDisk, "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["newer"]}');
  });
});

/**
 * `create` deletes every backup older than the retention window. It is the
 * one path in the command that removes data the user did not name, so what it
 * may touch is pinned: only directories with a backup's exact name, only past
 * the window, never the backup it just made.
 */
describe("create: retention prune", () => {
  const DAY = 86_400_000;

  it("removes only backup directories past the window, keeping newer ones, foreign entries and the new backup", async () => {
    liveFixture();
    const expired = backupName(new Date(Date.now() - (paths.retentionDays + 3) * DAY));
    const recent = backupName(new Date(Date.now() - 2 * DAY));
    for (const name of [expired, recent]) {
      mkdirSync(join(paths.backups, name, "data"), { recursive: true });
      writeFileSync(join(paths.backups, name, "config.json"), "{}");
    }
    // Old by date, but not something this command made: never touched.
    mkdirSync(join(paths.backups, "2020-01-01_0000-keep"), { recursive: true });
    mkdirSync(join(paths.backups, "notes"), { recursive: true });
    writeFileSync(join(paths.backups, "2020-01-01_0001"), "a file with a backup's name");

    const { logs } = await run(["create"]);

    const left = readdirSync(paths.backups).sort();
    expect(left).not.toContain(expired);
    expect(left).toContain(recent);
    expect(left).toEqual(expect.arrayContaining(["2020-01-01_0000-keep", "notes", "2020-01-01_0001"]));
    // The backup it just made: the one name that is neither seeded nor foreign.
    const created = left.filter((n) => ![recent, "2020-01-01_0000-keep", "notes", "2020-01-01_0001"].includes(n));
    expect(created).toHaveLength(1);
    expect(existsSync(join(paths.backups, created[0], "config.json"))).toBe(true);
    expect(logs.join("\n")).toContain(`Pruned 1 backup(s) older than ${paths.retentionDays} days.`);
  });

  it("prunes nothing, and says nothing about it, when every backup is inside the window", async () => {
    liveFixture();
    const recent = backupName(new Date(Date.now() - DAY));
    mkdirSync(join(paths.backups, recent), { recursive: true });

    const { logs } = await run(["create"]);

    expect(readdirSync(paths.backups)).toContain(recent);
    expect(logs.join("\n")).not.toContain("Pruned");
  });
});

describe("create: unfinished backups", () => {
  it("leaves nothing behind when a copy fails", async () => {
    liveFixture();
    writeFileSync(join(paths.tomoHome, "data", "tomo.db"), "not a database ".repeat(100));
    await expect(run(["create"])).rejects.toThrow();
    expect(readdirSync(paths.backups)).toEqual([]);
  });

  it("removes the staging directory of a killed backup, never one that may still be copying or that is not its own", async () => {
    liveFixture();
    const old = new Date(Date.now() - 3 * 86_400_000);
    const names = { killed: "2020-01-01_0300.tmp", copying: "2020-01-02_0300.tmp", foreign: "mine.tmp" };
    for (const name of Object.values(names)) {
      mkdirSync(join(paths.backups, name), { recursive: true });
      if (name !== names.copying) utimesSync(join(paths.backups, name), old, old);
    }
    const { logs } = await run(["create"]);
    const left = readdirSync(paths.backups);
    expect(left).not.toContain(names.killed);
    expect(left).toEqual(expect.arrayContaining([names.copying, names.foreign]));
    expect(logs.join("\n")).toContain("Backup complete");
  });
});

describe("restore: refuses while the daemon runs", () => {
  const BACKUP_NAME = "2026-01-01_1200";

  function backupAndLive(): void {
    mkdirSync(join(paths.backups, BACKUP_NAME, "data"), { recursive: true });
    writeFileSync(join(paths.backups, BACKUP_NAME, "data", "restored.txt"), "from backup");
    writeFileSync(join(paths.backups, BACKUP_NAME, "config.json"), '{"from":"backup"}');
    mkdirSync(join(paths.tomoHome, "data"), { recursive: true });
    writeFileSync(join(paths.tomoHome, "data", "live.txt"), "live");
    writeFileSync(join(paths.tomoHome, "config.json"), '{"from":"live"}');
  }

  it("refuses, touching nothing, when the pid file names a live process", async () => {
    backupAndLive();
    // A legacy one-line pid file: no identity line, so plain liveness decides,
    // and this test process is certainly alive.
    writeFileSync(paths.pidFile, `${process.pid}\n`);

    const { errors, exitCodes } = await run(["restore", BACKUP_NAME]);

    expect(errors.join("\n")).toContain("Tomo daemon is running");
    expect(exitCodes).toContain(1);
    expect(readFileSync(join(paths.tomoHome, "data", "live.txt"), "utf-8")).toBe("live");
    expect(existsSync(join(paths.tomoHome, "data", "restored.txt"))).toBe(false);
    expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toContain("live");
  });

  it.skipIf(process.getuid?.() === 0)("refuses, touching nothing, when the pid file cannot be read: it may name a live daemon", async () => {
    backupAndLive();
    writeFileSync(paths.pidFile, `${process.pid}\n`);
    chmodSync(paths.pidFile, 0o000);

    const { errors, exitCodes } = await run(["restore", BACKUP_NAME]);

    expect(errors.join("\n")).toContain("Tomo daemon may be running");
    expect(exitCodes).toContain(1);
    expect(existsSync(join(paths.tomoHome, "data", "restored.txt"))).toBe(false);
    expect(readFileSync(join(paths.tomoHome, "config.json"), "utf-8")).toContain("live");
  });

  it("goes ahead over a stale pid file whose process is gone", async () => {
    backupAndLive();
    // The pid of a child that has already exited and been reaped.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(paths.pidFile, `${gone}\n`);

    const { logs, exitCodes } = await run(["restore", BACKUP_NAME]);

    expect(exitCodes).not.toContain(1);
    expect(logs.join("\n")).toContain("Restore complete.");
    expect(readFileSync(join(paths.tomoHome, "data", "restored.txt"), "utf-8")).toBe("from backup");
  });
});

/**
 * Tomo's database is never file-copied: a copy of a live tomo.db and its -wal
 * can come from two moments. `create` writes one VACUUM INTO snapshot (WAL
 * content included), and `restore` checks the database before anything moves.
 */
describe("the database (data/tomo.db)", () => {
  const dbPath = () => join(paths.tomoHome, "data", "tomo.db");

  it("create writes a consistent snapshot, rows still in the WAL included, and no -wal/-shm", async () => {
    liveFixture();
    const { openTomoDb } = await import("../src/db/index.js");
    // Held open, like the daemon's connection: the row lives in the -wal.
    const live = openTomoDb(dbPath());
    live.run("INSERT INTO pending_notes (session_key, position, note) VALUES ('dm:owner', 0, 'only in the wal')");
    expect(existsSync(`${dbPath()}-wal`)).toBe(true);
    try {
      const { logs, exitCodes } = await run(["create"]);
      expect(exitCodes).toEqual([]);
      expect(logs.join("\n")).toContain("data/tomo.db (consistent snapshot)");
    } finally {
      live.close();
    }
    const backup = join(paths.backups, readdirSync(paths.backups)[0]);
    expect(readdirSync(join(backup, "data")).filter((f) => f.startsWith("tomo.db"))).toEqual(["tomo.db"]);
    const copy = openTomoDb(join(backup, "data", "tomo.db"), { readOnly: true });
    expect(copy.all("SELECT note FROM pending_notes")).toEqual([{ note: "only in the wal" }]);
    copy.close();
  });

  it("restore refuses a backup whose database fails integrity_check, and replaces nothing", async () => {
    liveFixture();
    const { openTomoDb } = await import("../src/db/index.js");
    openTomoDb(dbPath()).close();
    expect((await run(["create"])).exitCodes).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    writeFileSync(join(paths.backups, name, "data", "tomo.db"), "garbage ".repeat(600));
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":["live"]}');

    const { errors, exitCodes } = await run(["restore", name]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toMatch(/data\/: staged copy failed its check/);
    expect(errors.join("\n")).toContain("Nothing was replaced");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
  });

  // This Tomo would refuse to start on it: restoring it would leave the owner with no working Tomo.
  it("restore refuses a backup whose database a newer Tomo wrote, and replaces nothing", async () => {
    liveFixture();
    const { openTomoDb } = await import("../src/db/index.js");
    openTomoDb(dbPath()).close();
    expect((await run(["create"])).exitCodes).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    const staged = openTomoDb(join(paths.backups, name, "data", "tomo.db"));
    staged.run("PRAGMA user_version = 9999");
    staged.close();
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":["live"]}');

    const { errors, exitCodes } = await run(["restore", name]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toMatch(/written by a newer Tomo \(schema version 9999/);
    expect(errors.join("\n")).toContain("Nothing was replaced");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
  });
});

/**
 * `data/opencode` holds the optional OpenCode runtime (360 MB of packages) and
 * its state, where the ChatGPT sign-in is plain JSON. A backup leaves it out,
 * and a restore, which swaps the whole of `data/`, keeps the one that is there.
 */
describe("data/opencode (the OpenCode runtime and its sign-in)", () => {
  const opencode = join(paths.tomoHome, "data", "opencode");
  const SIGN_IN = '{"refresh":"not-for-a-backup"}';
  function opencodeFixture(): void {
    mkdirSync(join(opencode, "state"), { recursive: true, mode: 0o700 });
    writeFileSync(join(opencode, "state", "sessions.db"), SIGN_IN, { mode: 0o600 });
    mkdirSync(join(opencode, "runtime", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(opencode, "runtime", "node_modules", "pkg", "index.js"), "export {};\n");
  }
  const filesOf = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort();

  it("create leaves it out, says so, and copies the rest of data/ as before", async () => {
    liveFixture();
    opencodeFixture();
    const { logs, errors } = await run(["create"]);
    expect(errors).toEqual([]);
    const backup = join(paths.backups, readdirSync(paths.backups)[0]);
    expect(existsSync(join(backup, "data", "opencode"))).toBe(false);
    expect(filesOf(backup).filter((file) => file.includes("opencode"))).toEqual([]);
    expect(readFileSync(join(backup, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(logs.join("\n")).toContain("[--] data/opencode/ (left out");
  });

  it("create leaves out the phones that get notifications, and their keys", async () => {
    liveFixture();
    writeFileSync(join(paths.tomoHome, "data", "push-devices.json"), "{}");
    await run(["create"]);
    expect(filesOf(paths.backups).filter((file) => file.includes("push-devices"))).toEqual([]);
  });

  it("create leaves out the pictures tools returned", async () => {
    liveFixture();
    const web = join(paths.tomoHome, "data", "web");
    mkdirSync(join(web, "tool-images"), { recursive: true });
    writeFileSync(join(web, "tool-images", "index.jsonl"), "{}\n");
    writeFileSync(join(web, "requests.jsonl"), "{}\n");
    await run(["create"]);
    const copied = filesOf(paths.backups);
    expect(copied.filter((file) => file.includes("tool-images"))).toEqual([]);
    expect(copied.some((file) => file.endsWith("requests.jsonl"))).toBe(true);
  });

  it("create copies the web view's copies of what Tomo sent, from data/", async () => {
    liveFixture();
    const store = join(paths.tomoHome, "data", "web", "outgoing");
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "index.jsonl"), "{}\n");
    writeFileSync(join(store, `${"a".repeat(32)}.png`), "PNG");
    await run(["create"]);
    const copied = filesOf(paths.backups);
    expect(copied.some((file) => file.endsWith(join("data", "web", "outgoing", "index.jsonl")))).toBe(true);
    expect(copied.some((file) => file.endsWith(join("data", "web", "outgoing", `${"a".repeat(32)}.png`)))).toBe(true);
  });

  it("an install without it is backed up and restored exactly as before, with nothing said about it", async () => {
    liveFixture();
    const created = await run(["create"]);
    const name = readdirSync(paths.backups)[0];
    const before = filesOf(join(paths.tomoHome, "data"));
    const restored = await run(["restore", name]);
    expect(restored.logs.join("\n")).toContain("Restore complete.");
    expect([...created.logs, ...restored.logs].join("\n")).not.toMatch(/opencode/i);
    expect(filesOf(join(paths.tomoHome, "data"))).toEqual(before);
  });

  it("restore keeps the runtime and the sign-in that are on the machine", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    // Installed and signed in after the backup was taken.
    opencodeFixture();
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":["newer"]}');

    const { logs } = await run(["restore", name]);

    expect(logs.join("\n")).toContain("Restore complete.");
    expect(logs.join("\n")).toContain("[ok] data/opencode/ (kept as it is");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(readFileSync(join(opencode, "state", "sessions.db"), "utf-8")).toBe(SIGN_IN);
    expect(statSync(join(opencode, "state", "sessions.db")).mode & 0o777).toBe(0o600);
    expect(statSync(join(opencode, "state")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(opencode, "runtime", "node_modules", "pkg", "index.js"))).toBe(true);
  });

  it("a backup that holds the folder itself (hand-made, or older) does not bring its sign-in back: the live one stays, and with none live there is none after", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    mkdirSync(join(paths.backups, name, "data", "opencode", "state"), { recursive: true });
    writeFileSync(join(paths.backups, name, "data", "opencode", "state", "sessions.db"), "the backup's own");
    opencodeFixture();

    const { logs } = await run(["restore", name]);

    expect(logs.join("\n")).toContain("Restore complete.");
    expect(readFileSync(join(opencode, "state", "sessions.db"), "utf-8")).toBe(SIGN_IN);
    // And it says so: the owner asked for this backup, and part of it was not put back.
    expect(logs).toContain("  [--] data/opencode/ in this backup was NOT restored: the runtime and sign-in on this machine stay.");

    rmSync(opencode, { recursive: true });
    const bare = await run(["restore", name]);
    expect(bare.logs.join("\n")).toContain("Restore complete.");
    expect(bare.logs).toContain("  [--] data/opencode/ in this backup was NOT restored (a backed-up ChatGPT sign-in is out of date). Run `tomo runtime install opencode` and `tomo login openai` if you use the OpenCode runtime.");
    expect(existsSync(opencode)).toBe(false);
    expect(existsSync(join(paths.backups, name, "data", "opencode", "state", "sessions.db"))).toBe(true);
  });

  it("a backup that holds data/opencode, restored on a home without the runtime, puts nothing of it on disk: not even in the staged copy", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    const inBackup = join(paths.backups, name, "data", "opencode");
    mkdirSync(join(inBackup, "state"), { recursive: true });
    writeFileSync(join(inBackup, "state", "sessions.db"), SIGN_IN);
    mkdirSync(join(inBackup, "runtime", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(inBackup, "runtime", "node_modules", "pkg", "index.js"), "export {};\n");
    const opencodeIn = (dir: string) => filesOf(dir).filter((file) => /opencode/i.test(file));
    const staged: string[][] = [];
    // Looked at right after the backup's data/ is copied into staging, before anything is dropped from it.
    renames.afterCopy = (to) => {
      if (to.startsWith(`${join(paths.tomoHome, "data")}.restoring-`)) staged.push(opencodeIn(to));
    };
    let restored;
    try {
      restored = await run(["restore", name]);
    } finally {
      renames.afterCopy = null;
    }
    expect(restored.logs.join("\n")).toContain("Restore complete.");
    expect(restored.logs).toContain("  [--] data/opencode/ in this backup was NOT restored (a backed-up ChatGPT sign-in is out of date). Run `tomo runtime install opencode` and `tomo login openai` if you use the OpenCode runtime.");
    expect(staged).toEqual([[]]);
    expect(opencodeIn(paths.tomoHome)).toEqual([]);
    expect(existsSync(join(inBackup, "state", "sessions.db"))).toBe(true);
  });

  it("restore refused by Tomo's maintenance lock names a ChatGPT sign-in only when the runtime is there and OpenCode's lock is held too", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    const path = join(paths.tomoHome, "tomo.lock");
    const maintenance = acquireMaintenanceLock(path);
    expect(maintenance).not.toBeNull();
    try {
      const plain = await run(["restore", name]);
      expect(plain.errors).toEqual([`Cannot restore: Tomo is running, or another maintenance command is (${path} is locked). Stop Tomo first (\`tomo stop\`), or wait for the other command to finish.`]);
      opencodeFixture();
      const signIn = acquireOpencodeLock(paths.tomoHome);
      try {
        const named = await run(["restore", name]);
        expect(named.errors).toEqual([`Cannot restore: A ChatGPT sign-in (\`tomo login openai\`) is open, or Tomo is running, or another maintenance command is (${path} is locked). Let the sign-in finish (or press Ctrl-C in it), or stop Tomo first (\`tomo stop\`), or wait for the other command to finish.`]);
      } finally {
        signIn?.release();
      }
    } finally {
      maintenance?.release();
    }
  });

  it("a backup without data/opencode is staged by main's own copy: cpSync with no filter, the same options, nothing left out", async () => {
    liveFixture();
    opencodeFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    expect(existsSync(join(paths.backups, name, "data", "opencode"))).toBe(false);
    const stagingOf = (to: string) => to.startsWith(`${join(paths.tomoHome, "data")}.restoring-`) && !to.slice(join(paths.tomoHome, "data").length).includes("/");
    renames.copies.length = 0;
    expect((await run(["restore", name])).logs.join("\n")).toContain("Restore complete.");
    const dataCopies = renames.copies.filter((c) => stagingOf(c.to));
    expect(dataCopies.map((c) => c.options)).toEqual([{ recursive: true, dereference: false, verbatimSymlinks: true }]);

    // With one in the backup, and only then, the copy leaves it out.
    mkdirSync(join(paths.backups, name, "data", "opencode"), { recursive: true });
    renames.copies.length = 0;
    expect((await run(["restore", name])).logs.join("\n")).toContain("Restore complete.");
    const filtered = renames.copies.filter((c) => stagingOf(c.to));
    expect(filtered).toHaveLength(1);
    expect(typeof (filtered[0].options as { filter?: unknown }).filter).toBe("function");
  });

  it("keepOpencodeData refuses, rather than call it absent, a live folder it cannot look at; a link is not followed or carried", () => {
    const base = join(paths.home, "keep-opencode");
    mkdirSync(base, { recursive: true });
    try {
      const staged = join(base, "staged");
      mkdirSync(join(staged, "opencode"), { recursive: true });
      writeFileSync(join(base, "not-a-dir"), "");
      expect(() => keepOpencodeData(join(base, "not-a-dir"), staged)).toThrow(/cannot look at/);
      // Nothing was dropped from the staged tree before the refusal.
      expect(existsSync(join(staged, "opencode"))).toBe(true);

      const elsewhere = join(base, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, "keep.txt"), "kept");
      mkdirSync(join(base, "live"));
      symlinkSync(elsewhere, join(base, "live", "opencode"));
      // The backup's own copy goes; the live link is made again as the link it is, and what it points at is not read or copied.
      expect(keepOpencodeData(join(base, "live"), staged)).toEqual({ kept: "link", droppedBackupCopy: true });
      expect(lstatSync(join(staged, "opencode")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(staged, "opencode"))).toBe(elsewhere);
      expect(readFileSync(join(elsewhere, "keep.txt"), "utf-8")).toBe("kept");

      // A second time, over the link it staged: the link is unlinked, not followed.
      expect(keepOpencodeData(join(base, "absent"), staged)).toEqual({ kept: "none", droppedBackupCopy: true });
      expect(readFileSync(join(elsewhere, "keep.txt"), "utf-8")).toBe("kept");
      expect(keepOpencodeData(join(base, "absent"), staged)).toEqual({ kept: "none", droppedBackupCopy: false });

      mkdirSync(join(base, "odd"));
      writeFileSync(join(base, "odd", "opencode"), "a file");
      expect(() => keepOpencodeData(join(base, "odd"), staged)).toThrow(/neither a folder nor a link/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("says nothing about data/opencode when neither the machine nor the backup has one, and one line for each thing it did otherwise", () => {
    expect(opencodeRestoreLines({ kept: "none", droppedBackupCopy: false })).toEqual([]);
    expect(opencodeRestoreLines({ kept: "folder", droppedBackupCopy: false })).toEqual(["  [ok] data/opencode/ (kept as it is: not part of a backup)"]);
    expect(opencodeRestoreLines({ kept: "link", droppedBackupCopy: false })).toEqual(["  [ok] data/opencode (a link; kept as the link it is: not part of a backup)"]);
    expect(opencodeRestoreLines({ kept: "link", droppedBackupCopy: true })).toHaveLength(2);
  });

  it("restore keeps a live data/opencode that is a link as that link, and says so", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    const elsewhere = join(paths.home, "opencode-elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "keep.txt"), "kept");
    symlinkSync(elsewhere, opencode);

    const { logs } = await run(["restore", name]);

    expect(logs.join("\n")).toContain("Restore complete.");
    expect(logs).toContain("  [ok] data/opencode (a link; kept as the link it is: not part of a backup)");
    expect(readlinkSync(opencode)).toBe(elsewhere);
    expect(readFileSync(join(elsewhere, "keep.txt"), "utf-8")).toBe("kept");
    // A link is not a folder of this install: no lock was made through it.
    expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
  });

  it("restore refuses while a `tomo runtime` command or a sign-in holds OpenCode's lock, and moves nothing", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    opencodeFixture();
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "changed since the backup");
    const held = acquireOpencodeLock(paths.tomoHome);
    expect(held).not.toBeNull();
    try {
      const refused = await run(["restore", name]);
      expect(refused.errors.join("\n")).toMatch(/Cannot restore: the OpenCode runtime is in use: another `tomo runtime` command, a ChatGPT sign-in \(`tomo login openai`\) or `tomo backup restore` is working on it \(.*opencode\.lock is locked\)\. Let it finish and restore again\./);
      expect(refused.exitCodes).toEqual([1]);
      expect(refused.prompts).toBe("");
      expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe("changed since the backup");
    } finally {
      held?.release();
    }
    // Let go of, and with it the locks the refused restore took: the next one runs.
    expect((await run(["restore", name])).logs.join("\n")).toContain("Restore complete.");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":[]}');
    expect(readFileSync(join(opencode, "state", "sessions.db"), "utf-8")).toBe(SIGN_IN);
  });

  it("an install without the runtime gets nothing OpenCode-related from a restore: no lock file, nothing named opencode", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    // A backup makes none.
    expect(existsSync(join(paths.tomoHome, "opencode.lock"))).toBe(false);
    const before = readdirSync(paths.tomoHome).sort();
    const dataBefore = filesOf(join(paths.tomoHome, "data"));
    expect(filesOf(paths.tomoHome).filter((file) => /opencode/i.test(file))).toEqual([]);

    const restored = await run(["restore", name]);

    expect(restored.errors).toEqual([]);
    expect(restored.logs.join("\n")).toContain("Restore complete.");
    expect(restored.logs.join("\n")).not.toMatch(/opencode/i);
    const added = readdirSync(paths.tomoHome).filter((entry) => !before.includes(entry) && !entry.includes("pre-restore"));
    // `tomo.lock` is the maintenance lock a restore makes, and the only new file.
    expect(added.sort()).toEqual(["tomo.lock"]);
    expect(filesOf(paths.tomoHome).filter((file) => /opencode/i.test(file))).toEqual([]);
    expect(filesOf(join(paths.tomoHome, "data"))).toEqual(dataBefore);
  });

  it("restore takes OpenCode's lock when data/opencode is there, as a folder or as a link to nothing, though no lock file is yet", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    for (const make of [opencodeFixture, () => symlinkSync(join(paths.home, "nowhere"), opencode)]) {
      make();
      rmSync(join(paths.tomoHome, "opencode.lock"), { force: true });
      let heldDuring = false;
      const restored = await run(["restore", name], (async function* () {
        const probe = existsSync(join(paths.tomoHome, "opencode.lock")) ? acquireOpencodeLock(paths.tomoHome) : undefined;
        probe?.release();
        heldDuring = probe === null;
        yield "y\n";
      })());
      expect(restored.logs.join("\n")).toContain("Restore complete.");
      expect(heldDuring).toBe(true);
      rmSync(opencode, { recursive: true, force: true });
    }
  });

  it("restore takes OpenCode's lock when only the lock file is there, and refuses while it is held", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "changed since the backup");
    // A first install holding it, before it has made data/opencode.
    const held = acquireOpencodeLock(paths.tomoHome);
    expect(held).not.toBeNull();
    expect(existsSync(opencode)).toBe(false);
    try {
      const refused = await run(["restore", name]);
      expect(refused.errors.join("\n")).toMatch(/Cannot restore: the OpenCode runtime is in use: .*opencode\.lock is locked\)\. Let it finish and restore again\./);
      expect(refused.exitCodes).toEqual([1]);
      expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe("changed since the backup");
    } finally {
      held?.release();
    }
    // Free again: the restore runs, and holds it while it does.
    let heldDuring = false;
    const restored = await run(["restore", name], (async function* () {
      const probe = acquireOpencodeLock(paths.tomoHome);
      probe?.release();
      heldDuring = probe === null;
      yield "y\n";
    })());
    expect(restored.logs.join("\n")).toContain("Restore complete.");
    expect(heldDuring).toBe(true);
  });

  it("a runtime install that starts while a restore waits at its prompt is refused and makes nothing, though data/opencode was not there when the restore began", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    expect(existsSync(opencode)).toBe(false);
    const npmRuns: string[] = [];
    let attempted = false;

    const restored = await run(["restore", name], (async function* () {
      // Runs when the prompt reads its answer: the restore holds its locks and has staged nothing yet.
      attempted = true;
      // The restore did not take OpenCode's lock (there was nothing of OpenCode's here): its own lock is what refuses.
      await expect(installOpencodeRuntime(paths.tomoHome, { run: async (command) => { npmRuns.push(command); return { code: 0, signal: null }; } })).rejects.toThrow(/`tomo backup restore` is running \(pid \d+\) and may be about to swap data\/\. Let it finish and run this again/);
      await expect(removeOpencodeRuntime(paths.tomoHome)).resolves.toBe(false);
      expect(existsSync(opencode)).toBe(false);
      yield "y\n";
    })());

    expect(attempted).toBe(true);
    expect(npmRuns).toEqual([]);
    expect(restored.logs.join("\n")).toContain("Restore complete.");
    expect(existsSync(opencode)).toBe(false);
  });

  it("holds the lock through the swap of data/ and through a rollback, and lets go after", async () => {
    liveFixture();
    expect((await run(["create"])).errors).toEqual([]);
    const name = readdirSync(paths.backups)[0];
    opencodeFixture();
    const liveData = join(paths.tomoHome, "data");
    const heldAt: Array<[string, boolean]> = [];
    const held = () => {
      const lock = acquireOpencodeLock(paths.tomoHome);
      lock?.release();
      return lock === null;
    };

    // A good restore: looked at right after the live data/ (with the lock file's old home, data/opencode/) has been moved aside, and after the staged tree is in.
    renames.before = (from, to) => {
      if (from === liveData) heldAt.push(["live data/ moved aside", held()]);
      if (to === liveData) heldAt.push(["staged data/ moved in", held()]);
    };
    try {
      expect((await run(["restore", name])).logs.join("\n")).toContain("Restore complete.");
    } finally {
      renames.before = null;
    }
    expect(heldAt).toEqual([["live data/ moved aside", true], ["staged data/ moved in", true]]);
    expect(held()).toBe(false);

    // A restore that fails in the middle of the swap and rolls back.
    heldAt.length = 0;
    writeFileSync(join(liveData, "cron", "jobs.json"), "changed since the backup");
    let failed = false;
    renames.before = (from, to) => {
      if (to === liveData && !failed && from.includes(".restoring-")) {
        failed = true;
        heldAt.push(["the swap fails", held()]);
        throw new Error("EIO: i/o error");
      }
      if (to === liveData && failed) heldAt.push(["rolled back", held()]);
    };
    let rolledBack;
    try {
      rolledBack = await run(["restore", name]);
    } finally {
      renames.before = null;
    }
    expect(failed).toBe(true);
    expect(rolledBack.errors.join("\n")).toMatch(/Restore failed/);
    expect(heldAt).toEqual([["the swap fails", true], ["rolled back", true]]);
    expect(readFileSync(join(liveData, "cron", "jobs.json"), "utf-8")).toBe("changed since the backup");
    expect(readFileSync(join(opencode, "state", "sessions.db"), "utf-8")).toBe(SIGN_IN);
    expect(held()).toBe(false);
  });
});
