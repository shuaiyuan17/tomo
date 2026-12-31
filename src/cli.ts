#!/usr/bin/env node
// The entry point. It checks the Node version before loading the rest: a
// static import of the CLI would load `node:sqlite` (and other modules an old
// Node lacks) before any line here runs. Keep this file's own imports to
// node-version.js, and its syntax plain.
import { nodeSupported, nodeVersionProblem } from "./node-version.js";

if (!nodeSupported(process.versions.node)) {
  // Loads only node:fs, node:path and node:url, which every Node that can run this file has.
  const { reinstallTarget } = await import("./install-kind.js");
  process.stderr.write(`${nodeVersionProblem(process.versions.node, reinstallTarget("plain"))}\n`);
  process.exit(1);
}
// `tomo task-bridge` speaks MCP on stdout: it must not load the CLI (or
// config, or the logger) first, so it is dispatched here.
if (process.argv[2] === "task-bridge") {
  const { taskBridgeMain } = await import("./cli/task-bridge.js");
  await taskBridgeMain();
} else {
  await import("./cli-main.js");
}
