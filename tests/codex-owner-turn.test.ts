import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodexOwnerTurn } from "../src/agent/codex-owner-turn.js";

let root: string, nativeHome: string, executable: string;
const fixture = async (data: object) => writeFile(join(root, "fixture.json"), JSON.stringify(data));
const run = (args: Partial<Parameters<typeof runCodexOwnerTurn>[0]> = {}) =>
  runCodexOwnerTurn({ text: "current", history: [{ role: "user", text: "earlier" }], executable, ...args });
const capture = async () => JSON.parse(await readFile(join(root, "capture"), "utf8"));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tomo-codex-owner-test-"));
  nativeHome = join(root, "original");
  await mkdir(nativeHome);
  await writeFile(join(nativeHome, "auth.json"), "fixture-only");
  await writeFile(join(nativeHome, "AGENTS.md"), "private instructions");
  vi.stubEnv("CODEX_HOME", nativeHome);
  vi.stubEnv("OPENAI_API_KEY", "must-not-be-inherited");
  vi.stubEnv("OPENAI_BASE_URL", "http://wrong.test");
  vi.stubEnv("CODEX_ACCESS_TOKEN", "must-not-be-inherited");
  executable = join(root, "fake-codex");
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json")));
const args = process.argv.slice(2), env = process.env;
if (args[0] === "login") {
  console.error(fixture.login ?? "Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] === "debug") {
  console.log(JSON.stringify({models:fixture.catalog ?? [
    {slug:"model-test-01",visibility:"list",tool_mode:"code_mode_only",priority:0},
    {slug:"model-test-02",visibility:"list",apply_patch_tool_type:"freeform",priority:1},
    {slug:"hidden-test",visibility:"hide",priority:2},
  ]}));
  process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (v) => { input += v; });
process.stdin.on("end", () => {
  const images = args.flatMap((tag,i) => tag === "--image" ? [fs.readFileSync(args[i+1], "utf8")] : []);
  fs.writeFileSync(path.join(__dirname, "capture"), JSON.stringify({
    args, images, input: JSON.parse(input), root: env.HOME, nativeHome: env.CODEX_HOME, cwd: process.cwd(),
    expectedCwd: fs.realpathSync(path.join(env.HOME, "chat")),
    catalog: JSON.parse(fs.readFileSync(path.join(env.HOME, "models.json"))),
    canUseBridge: env.TOMO_TASK_TOKEN === "test-token" && env.TOMO_TASK_SOCKET === "test-socket",
    linked: fs.readlinkSync(path.join(env.CODEX_HOME, "auth.json")),
    hasInstructions: fs.existsSync(path.join(env.CODEX_HOME, "AGENTS.md")),
    secretEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_ACCESS_TOKEN"].filter(k => env[k]),
  }));
  const event = (e) => console.log(JSON.stringify(e));
  event({type:"turn.started"});
  if (fixture.hang) { setInterval(() => {}, 10000); return; }
  if (fixture.worked) event({type:"item.completed",item:{type:"agent_message",text:"partial",phase:"commentary"}});
  if (fixture.mcp) event({type:"item.started",item:{type:"mcp_tool_call",server:fixture.mcp,tool:"todo_list",arguments:{}}});
  if (fixture.tool) event({type:"item.started",item:{type:"command_execution",command:"example"}});
  if (fixture.message) {
    event({type:"turn.failed",error:{message:fixture.message}});
    process.exitCode = 1; return;
  }
  event({type:"item.completed",item:{type:"agent_message",text:"first",phase:"commentary"}});
  event({type:"item.completed",item:{type:"agent_message",text:"answer",phase:"final_answer"}});
  event({type:"turn.completed"});
});
`);
  await chmod(executable, 0o700);
  await fixture({});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("native Codex owner conversation", () => {
  it("sends only the final answer, uses the CLI's login, and removes the isolated home and image", async () => {
    const onHandedOff = vi.fn(), onProgress = vi.fn();
    await expect(run({ images: [{ data: Buffer.from("picture"), mimeType: "image/png" }], onHandedOff, onProgress })).resolves.toBe("answer");
    const read = await capture();
    expect(read.input).toEqual({ history: [{ role: "user", text: "earlier" }], message: "current" });
    expect(read.images).toEqual(["picture"]);
    expect(read.args).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules", "--ephemeral", "read-only", 'forced_login_method="chatgpt"', "features.shell_tool=false", "features.plugins=false"]));
    expect(read.args).not.toContain("current");
    expect(read.linked).toBe(join(nativeHome, "auth.json"));
    expect(read.hasInstructions).toBe(false);
    expect(read.secretEnv).toEqual([]);
    expect(read.cwd).toBe(read.expectedCwd);
    await expect(stat(read.root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(nativeHome, "auth.json"), "utf8")).toBe("fixture-only");
    expect(onHandedOff).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("never hands off content when the CLI reports an API-key login or no file-backed login exists", async () => {
    const onHandedOff = vi.fn();
    await fixture({ login: "Logged in using an API key" });
    await expect(run({ onHandedOff })).rejects.toMatchObject({ kind: "auth", canRetry: false });
    await rm(join(nativeHome, "auth.json"));
    await expect(run({ onHandedOff })).rejects.toMatchObject({ kind: "auth" });
    expect(onHandedOff).not.toHaveBeenCalled();
    await expect(capture()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { message: '{"error":{"type":"usage_limit_reached"}}', worked: false, kind: "quota", canRetry: true },
    { message: '{"error":{"code":"usage_limit_reached"}}', worked: true, kind: "quota", canRetry: false },
    { message: "429. It says usage_limit_reached", worked: false, kind: "failed", canRetry: true },
  ])("classifies a terminal provider error without matching prose ($kind, retryable $canRetry)", async (row) => {
    await fixture(row);
    await expect(run()).rejects.toMatchObject({ kind: row.kind, canRetry: row.canRetry });
  });

  it("makes only the scoped host bridge available and never discloses its token in argv", async () => {
    const bridge = { name: "tomo_owner_aabbccddeeff", command: process.execPath, args: ["bridge", 'quote "'],
      env: [{ name: "TOMO_TASK_SOCKET", value: "test-socket" }, { name: "TOMO_TASK_TOKEN", value: "test-token" }] };
    await fixture({ mcp: bridge.name });
    await expect(run({ bridge })).resolves.toBe("answer");
    const read = await capture();
    expect(read.canUseBridge).toBe(true);
    expect(read.catalog.models).toEqual([expect.objectContaining({ slug: "model-test-02", shell_type: "disabled",
      apply_patch_tool_type: null, supports_search_tool: false, experimental_supported_tools: [] })]);
    expect(read.args.join(" ")).not.toContain("test-token");
    expect(read.args).toContain(`mcp_servers.${bridge.name}.args=${JSON.stringify(bridge.args)}`);
    await fixture({ mcp: bridge.name, message: '{"error":{"type":"usage_limit_reached"}}' });
    await expect(run({ bridge })).rejects.toMatchObject({ kind: "quota", canRetry: false });
    await fixture({ mcp: "untrusted" });
    await expect(run({ bridge })).rejects.toMatchObject({ kind: "failed", canRetry: false });
    await expect(run()).rejects.toMatchObject({ kind: "failed", canRetry: false });
    await fixture({ catalog: [{ slug: "model-test-03", visibility: "list", tool_mode: "code_mode_only" }] });
    const onToolsUnavailable = vi.fn();
    await expect(run({ bridge, onToolsUnavailable })).resolves.toBe("answer");
    expect(onToolsUnavailable).toHaveBeenCalledOnce();
    const plain = await capture();
    expect(plain.canUseBridge).toBe(false);
    expect(plain.catalog.models).toEqual([expect.objectContaining({ slug: "model-test-03", tool_mode: "code_mode_only" })]);
  });

  it("refuses an unexpected tool event without a reusable failure", async () => {
    await fixture({ tool: true });
    await expect(run()).rejects.toMatchObject({ kind: "failed", canRetry: false });
  });

  it("cancelling a running CLI cleans up after its actual exit", async () => {
    await fixture({ hang: true });
    const cancel = new AbortController();
    await expect(run({ signal: cancel.signal, onProgress: () => cancel.abort() })).rejects.toMatchObject({ kind: "interrupted", canRetry: false });
    await expect(stat((await capture()).root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
