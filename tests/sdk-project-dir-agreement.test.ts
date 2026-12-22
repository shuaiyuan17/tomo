import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";

/**
 * Tomo computes the SDK's project folder itself. A transcript put where Tomo
 * looks must be found by the SDK's own reader, whatever is in the workspace
 * path; it does not depend on what this machine's TMPDIR contains.
 */
const SESSION = "6f0c1a2b-3d4e-4f50-8a61-7b8c9d0e1f20";
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-project-dir-")));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, ".claude"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  ["a dot", "tomo.workspace"],
  ["an underscore", "tomo_workspace"],
  ["a space", "tomo workspace"],
  ["non-ASCII characters", "工作区🦀"],
  ["a name over the SDK's length limit", join("a".repeat(120), "b_".repeat(60))],
])("the SDK finds the transcript with %s in the workspace path", async (_label, name) => {
  const workspace = join(root, name);
  mkdirSync(workspace, { recursive: true });
  await expectSdkFindsTranscript(workspace);
});

it.each([
  ["is a symlink", "link"],
  ["is under a symlink", "link/below"],
])("the SDK finds the transcript when the workspace %s", async (_label, name) => {
  mkdirSync(join(root, "real", "below"), { recursive: true });
  symlinkSync(join(root, "real"), join(root, "link"));
  await expectSdkFindsTranscript(join(root, name));
  expect(sdkSessionsDirForWorkspace(join(root, name), root))
    .toBe(sdkSessionsDirForWorkspace(join(root, name.replace("link", "real")), root));
});

it("a workspace not made yet gets the folder it has once it is there", () => {
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "link"));
  const workspace = join(root, "link", "new", "workspace");
  const before = sdkSessionsDirForWorkspace(workspace, root);
  mkdirSync(workspace, { recursive: true });
  expect(before).toBe(sdkSessionsDirForWorkspace(workspace, root));
});

it("the SDK finds the transcript with a decomposed name in the workspace path", async () => {
  const workspace = join(root, "e\u0301te\u0301");
  mkdirSync(workspace);
  await expectSdkFindsTranscript(workspace);
  expect(sdkSessionsDirForWorkspace(workspace, root)).toMatch(process.platform === "darwin" ? /--t-$/ : /-e-te-$/);
});

async function expectSdkFindsTranscript(workspace: string): Promise<void> {
  const dir = sdkSessionsDirForWorkspace(workspace, root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SESSION}.jsonl`), JSON.stringify({
    parentUuid: null, isSidechain: false, type: "user", uuid: "00000000-0000-4000-8000-000000000001",
    timestamp: "2026-12-21T00:00:00.000Z", cwd: workspace, sessionId: SESSION, version: "2.1.325",
    message: { role: "user", content: "hello" },
  }) + "\n");

  expect(await getSessionMessages(SESSION, { dir: workspace })).toHaveLength(1);
}
