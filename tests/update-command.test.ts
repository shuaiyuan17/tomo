import { afterEach, beforeEach, expect, it, vi } from "vitest";

const versions = vi.hoisted(() => ({ current: "1.0.0", latest: "1.0.0" as string | null }));
vi.mock("../src/version.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/version.js")>(),
  getCurrentVersion: () => versions.current,
  fetchLatestVersion: async () => versions.latest,
}));
const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile,
}));

const { updateCommand } = await import("../src/cli/update.js");

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  execFile.mockReset();
  // npm fails, so a run that does try to install stops at process.exit.
  execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error) => void) => cb(new Error("npm stub")));
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
});
afterEach(() => vi.restoreAllMocks());

const run = () => updateCommand.parseAsync([], { from: "user" });

it.each([
  ["a newer local build", "1.2.0", "1.1.0"],
  ["a prerelease of a later version", "2.0.0-rc.1", "1.9.0"],
  ["the same version", "1.1.0", "1.1.0"],
])("does not install when the running version is %s", async (_label, current, latest) => {
  Object.assign(versions, { current, latest });
  await run();
  expect(execFile).not.toHaveBeenCalled();
});

it("installs when the registry has a newer release", async () => {
  Object.assign(versions, { current: "1.0.0", latest: "1.0.1" });
  await expect(run()).rejects.toThrow("exit 1");
  expect(execFile).toHaveBeenCalledWith("npm", ["install", "-g", "tomo-ai@latest"], expect.anything(), expect.any(Function));
});

it("says why it does nothing when the running build is ahead of the registry", async () => {
  Object.assign(versions, { current: "1.2.0", latest: "1.1.0" });
  await run();
  expect(logs.at(-1)).toContain("newer than the latest release");
});
