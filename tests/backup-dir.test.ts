import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { runBackupCommand } from "./helpers/backup-cli.js";

/**
 * `backup.dir`: `tomo backup` create / list / prune / restore against a
 * configured directory instead of `~/Backups/tomo`.
 *
 * The point of the setting is to keep multi-gigabyte archives off the system
 * disk, so the failure cases matter as much as the happy path: a configured
 * directory that is missing (its disk not mounted), not a directory, not
 * writable, or invalid in config.json must make `create` exit non-zero and
 * write NOTHING to the default location.
 *
 * Hermetic, the same way backup-commands.test.ts is: HOME, `node:os`,
 * `src/config.js` and the runtime paths all point into a temp tree, so
 * nothing here touches the real `~/Backups/tomo` or `~/.tomo`.
 */
const paths = vi.hoisted(() => {
  const home = `/tmp/tomo-backup-dir-${process.pid}`;
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  const tomoHome = `${home}/.tomo`;
  return {
    home,
    originalHome,
    defaultBackups: `${home}/Backups/tomo`,
    tomoHome,
    /** What the config mock answers for `config.backup`; set per test. */
    backup: { dir: null as string | null, error: null as string | null },
    /** What the config mock answers for `config.workspaceDir`. */
    workspaceDir: `${tomoHome}/workspace`,
  };
});

vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => paths.home }, homedir: () => paths.home };
});

vi.mock("../src/config.js", () => ({
  config: {
    tomoHome: paths.tomoHome,
    get workspaceDir() { return paths.workspaceDir; },
    sessionsDir: join(paths.tomoHome, "data", "sessions"),
    sdkSessionsDir: join(paths.tomoHome, "sdk-sessions"),
    dbPath: join(paths.tomoHome, "data", "tomo.db"),
    get backup() { return { ...paths.backup, retentionDays: 7 }; },
    diskGuard: { enabled: false, lowFreeGB: 8, criticalFreeGB: 3, checkMinutes: 5, path: null },
  },
  CONFIG_PATH: join(paths.tomoHome, "config.json"),
}));

vi.mock("../src/runtime-paths.js", () => ({
  defaultRuntimePaths: {
    tomoHome: paths.tomoHome,
    pidFile: join(paths.tomoHome, "tomo.pid"),
    watchSocketPath: join(paths.tomoHome, "watch.sock"),
  },
}));

const { statSync } = await import("node:fs");
const { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } = await import("node:fs");
const { backupCommand, setPromptOutput } = await import("../src/cli/backup.js");

const run = (argv: string[], answer?: Iterable<string> | AsyncIterable<string>) => runBackupCommand(backupCommand, setPromptOutput, argv, answer);

/** The configured directory, on "another disk". */
const EXTERNAL = `${paths.home}/external-disk/backups`;

afterAll(() => {
  rmSync(paths.home, { recursive: true, force: true });
  if (paths.originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = paths.originalHome;
});

beforeEach(() => {
  rmSync(paths.home, { recursive: true, force: true });
  paths.backup = { dir: null, error: null };
  paths.workspaceDir = join(paths.tomoHome, "workspace");
  mkdirSync(join(paths.tomoHome, "data", "cron"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":["live"]}');
  writeFileSync(join(paths.tomoHome, "config.json"), '{"channels":{}}');
  mkdirSync(join(paths.tomoHome, "workspace", "memory"), { recursive: true });
  writeFileSync(join(paths.tomoHome, "workspace", "memory", "MEMORY.md"), "# memory");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function backupName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** Nothing written at, or on the way to, the default location. */
function expectDefaultUntouched(): void {
  expect(existsSync(join(paths.home, "Backups"))).toBe(false);
}

describe("backup.dir set and usable", () => {
  beforeEach(() => {
    mkdirSync(EXTERNAL, { recursive: true });
    paths.backup = { dir: EXTERNAL, error: null };
  });

  it("create writes the backup into backup.dir, not the default", async () => {
    const { logs, errors, exitCodes } = await run(["create"]);

    expect(exitCodes).toEqual([]);
    expect(errors).toEqual([]);
    const names = readdirSync(EXTERNAL);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\d{4}-\d{2}-\d{2}_\d{4}$/);
    expect(readFileSync(join(EXTERNAL, names[0], "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
    expect(logs.join("\n")).toContain(`Creating backup: ${join(EXTERNAL, names[0])}`);
    expectDefaultUntouched();
  });

  it("create makes the backup folder owner-only, and leaves the configured folder's mode alone", async () => {
    chmodSync(EXTERNAL, 0o755);
    await run(["create"]);
    const [name] = readdirSync(EXTERNAL);
    expect(statSync(join(EXTERNAL, name ?? "")).mode & 0o777).toBe(0o700);
    expect(statSync(EXTERNAL).mode & 0o777).toBe(0o755);
  });

  it("list reads backup.dir", async () => {
    mkdirSync(join(EXTERNAL, "2026-01-02_0300"));
    const { logs } = await run(["list"]);
    expect(logs.join("\n")).toContain(`in ${EXTERNAL}`);
    expect(logs.join("\n")).toContain("2026-01-02_0300");
  });

  it("prune removes expired backups from backup.dir", async () => {
    const old = backupName(new Date(Date.now() - 30 * 86_400_000));
    mkdirSync(join(EXTERNAL, old));
    // An expired backup at the default location is not this command's business.
    mkdirSync(join(paths.defaultBackups, old), { recursive: true });

    await run(["create"]);

    expect(existsSync(join(EXTERNAL, old))).toBe(false);
    expect(existsSync(join(paths.defaultBackups, old))).toBe(true);
  });

  it("restore reads from backup.dir", async () => {
    expect((await run(["create"])).exitCodes).toEqual([]);
    const name = readdirSync(EXTERNAL)[0];
    writeFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), '{"jobs":["changed"]}');

    const { logs, errors } = await run(["restore", name]);

    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Restore complete.");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
  });

  it("restore refuses a name that exists only at the default location", async () => {
    mkdirSync(join(paths.defaultBackups, "2026-01-02_0300", "data"), { recursive: true });
    const { errors, exitCodes } = await run(["restore", "2026-01-02_0300"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain(EXTERNAL);
  });

  it("restore still refuses a symlinked backup entry inside backup.dir", async () => {
    const elsewhere = join(paths.home, "elsewhere");
    mkdirSync(join(elsewhere, "data"), { recursive: true });
    symlinkSync(elsewhere, join(EXTERNAL, "2026-01-02_0300"));
    const { errors, exitCodes } = await run(["restore", "2026-01-02_0300"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("Not a restorable backup");
    expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
  });

  it("works when backup.dir itself is reached through a symlink", async () => {
    const link = join(paths.home, "backups-link");
    symlinkSync(EXTERNAL, link);
    paths.backup = { dir: link, error: null };
    expect((await run(["create"])).exitCodes).toEqual([]);
    const name = readdirSync(EXTERNAL)[0];
    const { logs, errors } = await run(["restore", name]);
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Restore complete.");
  });
});

describe("backup.dir set but unusable: create refuses, nothing at the default", () => {
  it("a missing directory (disk not mounted) is not created", async () => {
    // Its parent exists, as a mount point's does when the disk is away.
    mkdirSync(join(paths.home, "external-disk"), { recursive: true });
    paths.backup = { dir: EXTERNAL, error: null };

    const { errors, exitCodes, logs } = await run(["create"]);

    expect(exitCodes).toEqual([1]);
    const message = errors.join("\n");
    expect(message).toContain(EXTERNAL);
    expect(message).toContain("does not exist");
    expect(message).toContain("backup.dir");
    expect(logs.join("\n")).not.toContain("Backup complete");
    expect(existsSync(EXTERNAL)).toBe(false);
    expectDefaultUntouched();
  });

  it("a path that is a file", async () => {
    mkdirSync(join(paths.home, "external-disk"), { recursive: true });
    writeFileSync(EXTERNAL, "");
    paths.backup = { dir: EXTERNAL, error: null };

    const { errors, exitCodes } = await run(["create"]);

    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("not a directory");
    expectDefaultUntouched();
  });

  it.skipIf(process.getuid?.() === 0)("a read-only directory", async () => {
    mkdirSync(EXTERNAL, { recursive: true });
    chmodSync(EXTERNAL, 0o555);
    paths.backup = { dir: EXTERNAL, error: null };
    try {
      const { errors, exitCodes } = await run(["create"]);
      expect(exitCodes).toEqual([1]);
      expect(errors.join("\n")).toContain("not writable");
      expect(readdirSync(EXTERNAL)).toEqual([]);
      expectDefaultUntouched();
    } finally {
      chmodSync(EXTERNAL, 0o755);
    }
  });

  it("a directory inside the tree the backup copies", async () => {
    const inside = join(paths.tomoHome, "workspace", "backups");
    mkdirSync(inside, { recursive: true });
    paths.backup = { dir: inside, error: null };

    const { errors, exitCodes } = await run(["create"]);

    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("which backups copy and restores replace");
    expect(readdirSync(inside)).toEqual([]);
    expectDefaultUntouched();
  });

  it.each([["create"], ["restore", "2026-01-02_0300"]])(
    "`%s`: a child named `..backups` of a workspace outside ~/.tomo counts as inside it",
    async (...argv) => {
      // Outside TOMO_HOME, so only the workspace check can catch it, and a
      // prefix test on `..` would wave it through.
      const workspace = join(paths.home, "projects", "workspace");
      mkdirSync(join(workspace, "memory"), { recursive: true });
      writeFileSync(join(workspace, "memory", "MEMORY.md"), "# live");
      paths.workspaceDir = workspace;
      const inside = join(workspace, "..backups");
      mkdirSync(join(inside, "2026-01-02_0300", "workspace"), { recursive: true });
      paths.backup = { dir: inside, error: null };

      const { errors, exitCodes } = await run(argv);

      expect(exitCodes).toEqual([1]);
      expect(errors.join("\n")).toContain("which backups copy and restores replace");
      expect(readdirSync(inside)).toEqual(["2026-01-02_0300"]);
      expect(readFileSync(join(workspace, "memory", "MEMORY.md"), "utf-8")).toBe("# live");
    },
  );

  it.each([["create"], ["list"], ["restore", "2026-01-02_0300"]])(
    "an invalid backup.dir in config.json refuses `%s` instead of using the default",
    async (...argv) => {
      // Something restorable at the default location, to prove it is not used.
      mkdirSync(join(paths.defaultBackups, "2026-01-02_0300", "data"), { recursive: true });
      paths.backup = { dir: null, error: 'backup.dir: must be an absolute (or ~/) path (got "backups"; using null)' };

      const { errors, exitCodes, logs } = await run(argv);

      expect(exitCodes).toEqual([1]);
      expect(errors.join("\n")).toContain("backup.dir");
      expect(errors.join("\n")).toContain("Cannot tell where backups go");
      expect(logs.join("\n")).not.toMatch(/Backup complete|Found \d+ backup|Restore complete/);
      expect(readdirSync(paths.defaultBackups)).toEqual(["2026-01-02_0300"]);
      expect(readFileSync(join(paths.tomoHome, "data", "cron", "jobs.json"), "utf-8")).toBe('{"jobs":["live"]}');
    },
  );
});

describe("backup.dir set but unusable: list and restore say so", () => {
  it("restore re-checks containment after the prompt (a symlinked workspace re-pointed meanwhile)", async () => {
    mkdirSync(EXTERNAL, { recursive: true });
    paths.backup = { dir: EXTERNAL, error: null };
    expect((await run(["create"])).exitCodes).toEqual([]);
    const name = readdirSync(EXTERNAL)[0];

    // The live workspace is reached through a link, which at first points at
    // the real one: the backups directory is not inside it...
    const link = join(paths.home, "ws-link");
    symlinkSync(join(paths.tomoHome, "workspace"), link);
    paths.workspaceDir = link;

    // ...until, while the prompt waits, the link is re-pointed at the disk
    // that holds the backups. The backup itself is untouched, so the
    // identity re-check alone would pass.
    async function* answer(): AsyncGenerator<string> {
      unlinkSync(link);
      symlinkSync(join(paths.home, "external-disk"), link);
      yield "y\n";
    }
    const { errors, exitCodes, logs } = await run(["restore", name], answer());

    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("which backups copy and restores replace");
    expect(logs.join("\n")).not.toContain("Restore complete");
    expect(existsSync(join(EXTERNAL, name, "workspace", "memory", "MEMORY.md"))).toBe(true);
  });

  it.each([["list"], ["restore", "2026-01-02_0300"]])("`%s` on a missing directory names it and exits 1", async (...argv) => {
    paths.backup = { dir: EXTERNAL, error: null };
    const { errors, exitCodes } = await run(argv);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain(`${EXTERNAL} does not exist`);
    expectDefaultUntouched();
  });

  it("restore refuses a backup.dir inside a tree it would replace, before touching anything", async () => {
    // A genuine backup, sitting inside the live workspace.
    const inside = join(paths.tomoHome, "workspace", "backups");
    mkdirSync(join(inside, "2026-01-02_0300", "workspace"), { recursive: true });
    writeFileSync(join(inside, "2026-01-02_0300", "workspace", "x.md"), "from backup");
    paths.backup = { dir: inside, error: null };

    const { errors, exitCodes } = await run(["restore", "2026-01-02_0300"]);

    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("which backups copy and restores replace");
    expect(readFileSync(join(paths.tomoHome, "workspace", "memory", "MEMORY.md"), "utf-8")).toBe("# memory");
    expect(existsSync(join(inside, "2026-01-02_0300", "workspace", "x.md"))).toBe(true);
  });
});

/**
 * A mount point is refused outright: an unmounted disk can leave an empty
 * directory at its mount point on the system disk that passes every other
 * check. `/dev` is a mount point (devfs / devtmpfs) on macOS and Linux alike.
 */
const devIsMountPoint = (() => {
  try {
    return statSync("/dev").dev !== statSync("/").dev;
  } catch {
    return false;
  }
})();

describe("backup.dir is a mount point", () => {
  it.skipIf(!devIsMountPoint)("create refuses and asks for a folder inside it", async () => {
    paths.backup = { dir: "/dev", error: null };
    const { errors, exitCodes } = await run(["create"]);
    expect(exitCodes).toEqual([1]);
    expect(errors.join("\n")).toContain("is the mount point of a disk");
    expectDefaultUntouched();
  });
});

describe("backup.dir not set", () => {
  it("create still writes to ~/Backups/tomo, creating it", async () => {
    const { exitCodes } = await run(["create"]);
    expect(exitCodes).toEqual([]);
    expect(readdirSync(paths.defaultBackups)).toHaveLength(1);
  });
});
