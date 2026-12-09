#!/usr/bin/env node
// The entry point. It checks the Node version BEFORE loading the rest: a
// static import of the CLI would load `node:sqlite` (and other modules an old
// Node lacks) before any line here runs. Keep this file's own imports to
// node-version.js, and its syntax plain.
import { nodeVersionProblem } from "./node-version.js";

const problem = nodeVersionProblem(process.versions.node);
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
await import("./cli-main.js");
