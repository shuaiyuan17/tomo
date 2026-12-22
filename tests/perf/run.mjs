#!/usr/bin/env node
/* global console, fetch, process, setTimeout */
/** Starts the sandbox, runs one measurement against it, stops it. See README.md. */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const NAMES = ["first-load", "first-open", "long-day", "running"];
const here = import.meta.dirname, root = resolve(here, "../..");
const { values, positionals: [name] } = parseArgs({ allowPositionals: true, options: { phone: { type: "boolean" }, assets: { type: "string" } } });
if (!NAMES.includes(name)) { console.error(`usage: node tests/perf/run.mjs ${NAMES.join("|")} [--phone] [--assets <dir>]`); process.exit(2); }
const assets = resolve(values.assets ?? join(root, "dist/web-assets"));
if (!existsSync(join(assets, "index.html"))) { console.error(`${assets} has no build: npm run build`); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), "tomo-perf-"));
const env = { ...process.env, PERF_DIR: dir, PERF_ASSETS: assets, ...(values.phone ? { PERF_PHONE: "1" } : {}) };
let log = "";
const sandbox = spawn(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.perf.config.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
for (const stream of [sandbox.stdout, sandbox.stderr]) stream.on("data", (data) => { log += data; });
const ended = new Promise((done) => { sandbox.on("exit", done); });
const info = join(dir, "sandbox.json");
const clean = () => { sandbox.kill(); rmSync(dir, { recursive: true, force: true }); };
process.on("exit", clean);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

while (!existsSync(info)) {
  if (sandbox.exitCode !== null) throw new Error(`the sandbox did not start\n${log}`);
  await new Promise((done) => setTimeout(done, 200));
}
const measure = spawn(process.execPath, [join(here, `${name}.mjs`)], { env, stdio: "inherit" });
process.on("exit", () => measure.kill());
const status = await new Promise((done) => { measure.on("exit", (code) => done(code ?? 1)); });
if (status) console.error(log);
await fetch(`${JSON.parse(readFileSync(info, "utf8")).control}/stop`);
await ended;
process.exit(status);
