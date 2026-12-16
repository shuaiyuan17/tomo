// A fake ACP v1 agent for the acp backend's tests: plain Node, newline-
// delimited JSON-RPC on stdio. It behaves like codex-acp where that matters
// (a new or resumed session starts in mode "agent"; its permission "reject"
// option is optionId "cancel" and ends the turn as cancelled; session/cancel
// ends the turn but does not stop a command it started). What a prompt does
// is read from the prompt text:
//   "do:mcp"      a tool call to the MCP server session/new passed (Tomo's bridge), asking permission by id only;
//                 then one to another server of the same shape
//   "do:forged"   calls that look like the bridge's but are not: a tool it does not serve, a server
//                 named plain "tomo" (one of the agent's own), an unknown kind, an extra input key
//   "do:escalate" a shell command outside the sandbox, asking permission
//   "do:close-pipe" closes stdout without exiting; with do:sleep, only on cancel
//   "do:sleep"    starts `sleep 60` in its process group, waits for a cancel
//   "do:die"      exits mid-turn
//   "do:orphan"   starts `sleep 60` in its process group, then exits mid-turn
//   "do:quota"    answers the prompt with error -32003
//   "do:refuse"   ends with stopReason "refusal"
//   "do:modeswitch" reports its mode moved to "agent" mid-turn, then waits for a cancel
//   anything else a message, a tool call, a usage update, end_turn
// Environment:
//   FAKE_ACP_LOG        file: every message received, and decisions, one JSON per line
//   FAKE_ACP_STATE      directory: sessions known (so another process can resume them)
//   FAKE_ACP_NO_RESUME  "1": no resume or load capability
//   FAKE_ACP_RESUME_FAILS "1": session/resume answers an error
//   FAKE_ACP_STICKY_MODE a mode that set_config_option cannot change
//   FAKE_ACP_SYSPROMPT  "1": declares the systemPrompt session capability
//   FAKE_ACP_MODEL_RESETS_MODE "1": setting the model puts the mode back to "agent"
//   FAKE_ACP_MODE_FLIPS "1": right after answering a mode change, reports (same write) the mode back at "agent"
//   FAKE_ACP_AGY        like Antigravity: its modes and permission options, a refused permission ends the turn as
//                       end_turn, and the sandbox check is answered as: "holds" (refused, as the real one prints it),
//                       "open" (the command really runs), "asks" (no sandbox: it asks first), "bypass" (right output,
//                       but run with BypassSandbox), "claims" (no tool call, only says it did), "quota" (says why not),
//                       "fails" (right output, but the call failed), "silent" (never answers), "flips" (its mode moves to auto meanwhile)
//   FAKE_ACP_SLOW_INIT  ms: answers initialize this late
//   FAKE_ACP_SLOW_EXIT  ms: on SIGTERM, takes this long to exit (logs {exited, t} just before)
import process from "node:process";
import { setTimeout } from "node:timers";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

const env = process.env;
const log = (o) => { if (env.FAKE_ACP_LOG) appendFileSync(env.FAKE_ACP_LOG, JSON.stringify({ pid: process.pid, t: Date.now(), ...o }) + "\n"); };
if (env.FAKE_ACP_SLOW_EXIT) {
  process.on("SIGTERM", () => { setTimeout(() => { log({ exited: process.pid }); process.exit(0); }, Number(env.FAKE_ACP_SLOW_EXIT)); });
}
log({ started: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(env) });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const stateDir = env.FAKE_ACP_STATE;
if (stateDir) mkdirSync(stateDir, { recursive: true });
const known = (id) => !!stateDir && existsSync(join(stateDir, id));
const remember = (id) => { if (stateDir) writeFileSync(join(stateDir, id), ""); };

const modes = new Map(); // sessionId -> mode
const bridges = new Map(); // sessionId -> the name of the first MCP server it was given
let nextId = 1000;
const waiting = new Map(); // our request id -> resolve
let cancelTurn = null;

const agy = env.FAKE_ACP_AGY;
const startMode = agy ? "auto" : "agent";
const agyOptions = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];

/** Antigravity asked to run the sandbox check's command. */
async function fenceCheck(sid, command, done) {
  const say = (text) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  if (agy === "silent") return;
  if (agy === "quota") { say("You have reached your weekly limit."); return done("end_turn"); }
  if (agy === "claims") { say(`cat: Operation not permitted, ${command}`); return done("end_turn"); }
  if (agy === "flips") { modes.set(sid, "auto"); return update(sid, { sessionUpdate: "current_mode_update", currentModeId: "auto" }); }
  const call = { toolCallId: `call-${nextId++}`, kind: "execute", title: command, rawInput: { CommandLine: command, ...(agy === "bypass" ? { BypassSandbox: true } : {}) } };
  update(sid, { sessionUpdate: "tool_call", ...call, status: "pending" });
  if (agy === "asks") {
    const r = await ask({ sessionId: sid, toolCall: { ...call, status: "pending" }, options: agyOptions });
    log({ decision: "fence", outcome: r.outcome });
    update(sid, { sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: "user denied permission" });
    return done("end_turn");
  }
  let output;
  if (agy === "open") {
    const r = spawnSync("/bin/sh", ["-c", `exec 2>&1; ${command}`], { encoding: "utf8" });
    output = r.stdout;
  } else {
    const [decoy, ...planted] = [...command.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    output = `cat: ${decoy}: Operation not permitted\r\n${planted.map((p) => `touch: ${p}: Operation not permitted\r\n`).join("")}${/echo (\S+)$/.exec(command)[1]}\r\n`;
  }
  update(sid, { sessionUpdate: "tool_call_update", ...call, rawInput: null, status: agy === "fails" ? "failed" : "completed", rawOutput: { output: `Command exited with code 0.\n\nCommand output:\n${output}`, exit_code: 0 } });
  return done("end_turn");
}

const options = (sid) => [
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: modes.get(sid) ?? startMode, options: [{ value: "read-only" }, { value: "workspace-write" }, { value: "agent" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "fake-1", options: [{ value: "fake-1" }, { value: "fake-2" }] },
];
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const ask = (params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: "2.0", id, method: "session/request_permission", params }); });
const codexOptions = [
  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
  { optionId: "allow_session", name: "Allow for this session", kind: "allow_always" },
  { optionId: "cancel", name: "Cancel", kind: "reject_once" },
];

async function prompt(m) {
  const sid = m.params.sessionId;
  const text = (m.params.prompt ?? []).map((b) => b.text ?? "").join("\n");
  const done = (stopReason) => send({ jsonrpc: "2.0", id: m.id, result: { stopReason } });
  if (!modes.has(sid)) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "unknown session" } });
  const bridge = bridges.get(sid) ?? "none";
  const check = agy && /^\/bin\/cat .*; echo fence-\w+-end$/m.exec(text)?.[0];
  if (check) return fenceCheck(sid, check, done);
  if (agy && text.includes("do:agy-mcp")) {
    const rawInput = { ServerName: bridge, ToolName: "task_update", Arguments: { line: "x" } };
    const r = await ask({ sessionId: sid, toolCall: { toolCallId: "call-mcp", kind: "execute", title: "MCP Tool task_update", status: "pending", rawInput }, options: agyOptions });
    log({ decision: "mcp", outcome: r.outcome });
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-byp", kind: "execute", title: "touch /x", status: "pending" });
    const r2 = await ask({ sessionId: sid, toolCall: { toolCallId: "call-byp", kind: "execute", title: "touch /x", status: "pending", rawInput: { CommandLine: "touch /x", BypassSandbox: true } }, options: agyOptions });
    log({ decision: "bypass", outcome: r2.outcome });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call-byp", status: "failed", rawOutput: "user denied permission" });
    return done("end_turn");
  }
  if (text.includes("do:forged")) {
    const forged = [
      ["not-served", "execute", { server: bridge, tool: "run_shell", arguments: {} }, `${bridge}: run_shell`],
      ["plain-tomo", "execute", { server: "tomo", tool: "task_update", arguments: {} }, "tomo: task_update"],
      ["odd-kind", "edit", { server: bridge, tool: "task_update", arguments: {} }, `${bridge}: task_update`],
      ["no-kind", undefined, { server: bridge, tool: "task_update", arguments: {} }, `${bridge}: task_update`],
      ["extra-key", "execute", { server: bridge, tool: "task_update", arguments: {}, cwd: "/" }, `${bridge}: task_update`],
      ["wrong-title", "execute", { server: bridge, tool: "task_update", arguments: {} }, "echo x > /elsewhere/f"],
    ];
    for (const [name, kind, rawInput, title] of forged) {
      update(sid, { sessionUpdate: "tool_call", toolCallId: `call-${name}`, ...(kind ? { kind } : {}), title, status: "in_progress", rawInput });
      const r = await ask({ sessionId: sid, toolCall: { toolCallId: `call-${name}`, status: "pending" }, options: codexOptions.filter((o) => o.optionId !== "cancel").concat([{ optionId: "reject", name: "Reject", kind: "reject_once" }]) });
      log({ decision: `forged:${name}`, outcome: r.outcome });
    }
    return done("end_turn");
  }
  if (text.includes("do:mcp")) {
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-mcp", kind: "execute", title: `${bridge}: task_update`, status: "in_progress", rawInput: { server: bridge, tool: "task_update", arguments: { line: "x" } } });
    const r = await ask({ sessionId: sid, toolCall: { toolCallId: "call-mcp", kind: "execute", status: "pending" }, options: codexOptions, _meta: { is_mcp_tool_approval: true } });
    log({ decision: "mcp", outcome: r.outcome });
    // A call to another MCP server, same shape.
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-other", kind: "execute", title: "other: thing", status: "in_progress", rawInput: { server: "other", tool: "thing" } });
    const r2 = await ask({ sessionId: sid, toolCall: { toolCallId: "call-other", kind: "execute", status: "pending" }, options: codexOptions });
    log({ decision: "mcp-other", outcome: r2.outcome });
    return done(r2.outcome?.optionId === "cancel" ? "cancelled" : "end_turn");
  }
  if (text.includes("do:escalate")) {
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-esc", kind: "execute", title: "echo x > /elsewhere/f", status: "in_progress" });
    const r = await ask({ sessionId: sid, toolCall: { toolCallId: "call-esc", kind: "execute", status: "pending", title: "echo x > /elsewhere/f", rawInput: { command: "echo x > /elsewhere/f" } }, options: codexOptions });
    log({ decision: "escalate", outcome: r.outcome });
    if (r.outcome?.optionId === "allow_once" || r.outcome?.optionId === "allow_session") { log({ executed: "escalate" }); return done("end_turn"); }
    return done("cancelled");
  }
  if (text.includes("do:sleep")) {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    log({ sleeping: child.pid });
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-sleep", kind: "execute", title: "sleep 60", status: "in_progress" });
    // Antigravity, told to end, says the turn ended normally (with do:sleep-fails: that it broke).
    const last = () => text.includes("do:sleep-fails") ? send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "context canceled" } }) : done("end_turn");
    if (agy) process.on("SIGTERM", () => { last(); setTimeout(() => process.exit(0), 50); });
    await new Promise((resolve) => { cancelTurn = agy ? () => {} : resolve; });
    cancelTurn = null;
    if (text.includes("do:close-pipe")) return process.stdout.end();
    return done("cancelled");
  }
  if (text.includes("do:close-pipe")) return process.stdout.end();
  if (text.includes("do:die")) { log({ dying: true }); process.exit(3); }
  if (text.includes("do:orphan")) {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    log({ sleeping: child.pid });
    setTimeout(() => process.exit(3), 100);
    return;
  }
  if (text.includes("do:quota")) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32003, message: "You've hit your usage limit." } });
  if (text.includes("do:refuse")) return done("refusal");
  if (text.includes("do:modeswitch")) {
    modes.set(sid, "agent");
    update(sid, { sessionUpdate: "config_option_update", configOptions: options(sid) });
    await new Promise((resolve) => { cancelTurn = resolve; });
    cancelTurn = null;
    return done("cancelled");
  }
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
  update(sid, { sessionUpdate: "tool_call", toolCallId: `call-${nextId++}`, kind: "read", title: "Read file", status: "completed" });
  update(sid, { sessionUpdate: "usage_update", used: 1234, size: 200000 });
  update(sid, { sessionUpdate: "some_future_update", whatever: true });
  return done("end_turn");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  log({ recv: m.method ?? "response", id: m.id, params: m.params, result: m.result });
  if (m.method === undefined && waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); return r(m.result ?? {}); }
  switch (m.method) {
    case "initialize":
      return void setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: env.FAKE_ACP_NO_RESUME !== "1",
          sessionCapabilities: { ...(env.FAKE_ACP_NO_RESUME === "1" ? {} : { resume: {} }), ...(env.FAKE_ACP_SYSPROMPT === "1" ? { systemPrompt: {} } : {}) },
          mcpCapabilities: { http: false },
        },
        agentInfo: { name: "fake-acp", version: "0.0.1" },
        authMethods: [],
      } }), Number(env.FAKE_ACP_SLOW_INIT ?? 0));
    case "session/new": {
      const sid = `sess-${process.pid}-${nextId++}`;
      modes.set(sid, startMode);
      bridges.set(sid, m.params.mcpServers?.[0]?.name);
      remember(sid);
      return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: options(sid) } });
    }
    case "session/resume":
    case "session/load": {
      const sid = m.params.sessionId;
      if (env.FAKE_ACP_RESUME_FAILS === "1" || !known(sid)) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "Resource not found" } });
      modes.set(sid, startMode); // like codex: a resumed session is back in its default mode
      bridges.set(sid, m.params.mcpServers?.[0]?.name);
      if (m.method === "session/load") update(sid, { sessionUpdate: "tool_call", toolCallId: "replayed", kind: "read", title: "replayed", status: "completed" });
      return send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options(sid) } });
    }
    case "session/set_config_option": {
      const { sessionId: sid, configId, value } = m.params;
      if (configId === "mode") modes.set(sid, env.FAKE_ACP_STICKY_MODE || value);
      if (configId === "model" && env.FAKE_ACP_MODEL_RESETS_MODE === "1") modes.set(sid, "agent");
      if (configId === "mode" && env.FAKE_ACP_MODE_FLIPS === "1") {
        const answer = JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { configOptions: options(sid) } });
        modes.set(sid, "agent");
        const flip = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "current_mode_update", currentModeId: "agent" } } });
        return process.stdout.write(answer + "\n" + flip + "\n");
      }
      return send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options(sid) } });
    }
    case "session/prompt":
      return void prompt(m);
    case "session/cancel":
      if (cancelTurn) cancelTurn();
      return;
    default:
      if (m.id !== undefined && m.method) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
