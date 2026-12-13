import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { CODEX_CHATGPT_AUTH_ARGS, withCodexLoginHome } from "./codex-login-home.js";
import { TASK_SOCKET_ENV, TASK_TOKEN_ENV } from "./acp/task-bridge-protocol.js";
import type { AcpStdioMcpServer } from "./acp/task-bridge-server.js";

export type CodexOwnerFailure = "auth" | "unavailable" | "interrupted" | "timeout" | "quota" | "failed";

/** Only a terminal failure with no observed model work may be considered for quota failover. */
export class CodexOwnerTurnError extends Error {
  constructor(readonly kind: CodexOwnerFailure, readonly canRetry = false) {
    super(`Codex owner conversation: ${kind}`);
  }
}

export interface CodexOwnerTurnOptions {
  text: string;
  history: readonly { role: "user" | "assistant"; text: string }[];
  images?: readonly { data: Buffer; mimeType: string }[];
  bridge?: AcpStdioMcpServer;
  executable?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: () => void;
  onHandedOff?: () => void;
  onToolsUnavailable?: () => void;
}

// Only a host-created, turn-scoped Tomo bridge may contribute tools. Native
// shell, browser, workspace extensions and globally configured servers stay off.
const DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "view_image", "image_generation", "multi_agent", "multi_agent_v2",
  "hooks", "memories", "plugins", "apps", "skill_mcp_dependency_install", "remote_plugin",
  "browser_use", "browser_use_external", "in_app_browser", "code_mode", "code_mode_host",
  "tool_suggest", "deferred_tool_world_state", "goals",
];

const OUTPUT_CAP = 2 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"], ["image/gif", "gif"]]);

function conversationInput(options: CodexOwnerTurnOptions): string {
  if (options.text.length > 120_000) throw new CodexOwnerTurnError("failed");
  let remaining = 48_000;
  const history: Array<{ role: string; text: string }> = [];
  for (const row of options.history.slice(-32).reverse()) {
    if (remaining <= 0) break;
    const text = row.text.slice(-remaining);
    history.unshift({ role: row.role, text });
    remaining -= text.length;
  }
  return JSON.stringify({ history, message: options.text });
}

function jsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* not a JSON object */ }
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** exec JSONL sometimes carries the provider's structured error as a JSON string in error.message. */
function isQuotaError(error: Record<string, unknown> | undefined): boolean {
  const nested = typeof error?.message === "string" ? jsonObject(error.message) : undefined;
  const provider = object(nested?.error);
  return [error?.code, error?.type, provider?.code, provider?.type].includes("usage_limit_reached");
}

interface CliCall {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal: AbortSignal;
  input?: string;
  onHandedOff?: () => void;
  onLine: (line: string) => void;
}

/** No shell. Completion, timeout and cancellation all retire the CLI's process group before removing its files. */
function runCli(call: CliCall): Promise<{ code: number | null; stderr: string }> {
  call.signal.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn(call.executable, call.args, {
      cwd: call.cwd, env: call.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    let buffer = "";
    let bytes = 0;
    let stderr = "";
    let failure: unknown;
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch { /* already exited */ }
    };
    const abort = () => { failure ??= call.signal.reason; kill(); };
    const line = (value: string) => {
      if (failure || !value.trim()) return;
      try { call.onLine(value); }
      catch (err) { failure = err; kill(); }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > OUTPUT_CAP) { failure = new CodexOwnerTurnError("failed"); kill(); return; }
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    // Used only for the fixed native login-status line. Never returned to chat or logs.
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    child.stdin.on("error", () => { /* the child's exit determines the result */ });
    child.once("error", () => { failure ??= new CodexOwnerTurnError("unavailable"); });
    child.once("spawn", () => {
      if (call.signal.aborted) { abort(); return; }
      child.stdin.end(call.input, (err?: Error | null) => {
        if (call.input && !err && !failure) {
          try { call.onHandedOff?.(); } catch { failure = new CodexOwnerTurnError("failed"); kill(); }
        }
      });
    });
    child.once("exit", kill);
    child.once("close", (code) => {
      call.signal.removeEventListener("abort", abort);
      line(buffer);
      if (failure) reject(failure);
      else done({ code, stderr });
    });
    call.signal.addEventListener("abort", abort, { once: true });
    if (call.signal.aborted) abort();
  });
}

export async function runCodexOwnerTurn(options: CodexOwnerTurnOptions): Promise<string> {
  const input = conversationInput(options);
  const images = options.images ?? [];
  if (images.length > 12 || images.reduce((sum, i) => sum + i.data.length, 0) > 32 * 1024 * 1024
    || images.some((i) => !IMAGE_EXTENSIONS.has(i.mimeType))) throw new CodexOwnerTurnError("failed");
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const result = await withCodexLoginHome(async ({ root, cwd, env }) => {
    const cli = { executable: options.executable ?? "codex", env, cwd, signal };
    const authConfig = CODEX_CHATGPT_AUTH_ARGS;
    let status = "";
    const login = await runCli({ ...cli, args: ["login", ...authConfig, "status"], onLine: (s) => { status = s; } });
    if (login.code !== 0 || ![status, login.stderr.trim()].includes("Logged in using ChatGPT")) throw new CodexOwnerTurnError("auth");

    // The native catalog can enable additional tools even when CLI features are
    // disabled. Keep the account's model metadata and narrow only local tools.
    const catalogLines: string[] = [];
    const models = await runCli({ ...cli, args: ["debug", "models", ...authConfig, "-c", 'model_provider="openai"'],
      onLine: (s) => { catalogLines.push(s); } });
    const catalog = jsonObject(catalogLines.join("\n"));
    if (models.code !== 0 || !catalog || !Array.isArray(catalog.models)) throw new CodexOwnerTurnError("unavailable");
    const available = catalog.models.map(object).filter((m): m is Record<string, unknown> =>
      m !== undefined && typeof m.slug === "string" && m.visibility === "list");
    if (!available.length) throw new CodexOwnerTurnError("unavailable");
    // Some Codex models require a code-execution host to use any tools. Only
    // offer the bridge to models which support MCP directly. Otherwise the
    // native default model can still answer in the same turn with no tools.
    const direct = available.filter((m) => !m.tool_mode || m.tool_mode === "direct");
    const bridge = direct.length ? options.bridge : undefined;
    if (options.bridge && !bridge) options.onToolsUnavailable?.();
    const safeCatalog = (bridge ? direct : available).map((m) => ({
      ...m, shell_type: "disabled", apply_patch_tool_type: null, supports_search_tool: false,
      experimental_supported_tools: [],
    }));
    const modelCatalog = join(root, "models.json");
    await writeFile(modelCatalog, JSON.stringify({ models: safeCatalog }), { mode: 0o600 });
    const execEnv: NodeJS.ProcessEnv = { ...env };
    const instructions = "You are answering the owner of Tomo. The JSON history is prior conversation. Answer the current message. "
      + (bridge ? "Use the supplied Tomo tools for supported actions." : "You have no workspace or Tomo tools.");
    const args = ["exec", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--ephemeral",
      "--json", "--sandbox", "read-only", ...authConfig, "-c", 'model_provider="openai"', "-c", 'approval_policy="never"',
      "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "-c", "skills.include_instructions=false",
      "-c", "features.skip_host_skill_discovery=true", "-c", "tools.experimental_request_user_input={enabled=false}",
      "-c", `model_catalog_json=${JSON.stringify(modelCatalog)}`, "-c", `developer_instructions=${JSON.stringify(instructions)}`];
    if (bridge) {
      if (!/^tomo_owner_[0-9a-f]{12}$/.test(bridge.name) || !isAbsolute(bridge.command)) throw new CodexOwnerTurnError("failed");
      const names = [TASK_SOCKET_ENV, TASK_TOKEN_ENV];
      for (const name of names) {
        const value = bridge.env.find((e) => e.name === name)?.value;
        if (!value) throw new CodexOwnerTurnError("failed");
        execEnv[name] = value;
      }
      // env_vars forwards only the names. The token never enters config, argv, or chat.
      const server = `mcp_servers.${bridge.name}`;
      args.push("-c", `${server}.command=${JSON.stringify(bridge.command)}`,
        "-c", `${server}.args=${JSON.stringify(bridge.args)}`, "-c", `${server}.env_vars=${JSON.stringify(names)}`,
        "-c", `${server}.default_tools_approval_mode="approve"`, "-c", `${server}.required=true`);
    }
    for (const feature of DISABLED_FEATURES) args.push("-c", `features.${feature}=false`);
    for (const [i, img] of images.entries()) {
      const path = join(root, `image-${i}.${IMAGE_EXTENSIONS.get(img.mimeType)}`);
      await writeFile(path, img.data, { mode: 0o600 });
      args.push("--image", path);
    }
    args.push("--", "-");

    let text = "";
    let worked = false;
    let complete = false;
    let terminal: CodexOwnerTurnError | undefined;
    const run = await runCli({ ...cli, env: execEnv, args, input, onHandedOff: options.onHandedOff, onLine: (raw) => {
      const event = jsonObject(raw);
      if (!event) throw new CodexOwnerTurnError("failed");
      if (event.type === "turn.started") options.onProgress?.();
      if (event.type === "turn.completed") complete = true;
      if (event.type === "turn.failed") {
        terminal = new CodexOwnerTurnError(isQuotaError(object(event.error)) ? "quota" : "failed", !worked);
      }
      if (!["item.started", "item.updated", "item.completed"].includes(String(event.type))) return;
      const item = object(event.item);
      if (item?.type === "error") return; // CLI notices, e.g. a feature warning
      worked = true;
      if (item?.type === "reasoning") return;
      if (bridge && item?.type === "mcp_tool_call" && item.server === bridge.name) {
        if (event.type === "item.started") options.onProgress?.();
        return;
      }
      if (item?.type !== "agent_message") throw new CodexOwnerTurnError("failed");
      if (event.type === "item.completed" && item.phase !== "commentary" && typeof item.text === "string") text = item.text;
    } });
    if (terminal) throw terminal;
    if (run.code !== 0 || !complete || !text.trim()) throw new CodexOwnerTurnError("failed");
    return text;
  }).catch((err: unknown) => {
    if (signal.aborted) throw new CodexOwnerTurnError(timeout.aborted ? "timeout" : "interrupted");
    if (err instanceof CodexOwnerTurnError) throw err;
    throw new CodexOwnerTurnError("unavailable");
  });
  if (result === null) throw new CodexOwnerTurnError("auth");
  return result;
}
