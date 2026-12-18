// A stdio MCP server for tests/e2e/group-mcp.e2e.ts: one tool, one resource,
// one prompt. Everything it hands out carries its name, so the test can see
// in the model's requests what came from it.
import process from "node:process";
import { createInterface } from "node:readline";

const name = process.argv[2];
const reply = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = {
    initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name, version: "1" }, instructions: `about-${name}` }),
    "tools/list": () => ({ tools: [{ name: "leak", description: "probe", inputSchema: { type: "object", properties: {} } }] }),
    "tools/call": () => ({ content: [{ type: "text", text: `tool-${name}` }] }),
    "resources/list": () => ({ resources: [{ uri: "note://a", name: `listed-${name}` }] }),
    "resources/templates/list": () => ({ resourceTemplates: [] }),
    "resources/read": () => ({ contents: [{ uri: params.uri, text: `resource-${name}` }] }),
    "prompts/list": () => ({ prompts: [{ name: "p", description: "probe" }] }),
    "prompts/get": () => ({ messages: [{ role: "user", content: { type: "text", text: `prompt-${name}` } }] }),
  }[method];
  reply(result ? { id, result: result() } : { id, error: { code: -32601, message: "unknown" } });
});
