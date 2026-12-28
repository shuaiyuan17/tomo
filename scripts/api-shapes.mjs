#!/usr/bin/env node
/**
 * The web API's shapes (tests/web-api-shapes.test.ts), for clients outside
 * this repository.
 *
 *   npm run api:shapes -- --out <dir>   write web-api-examples.json (every response
 *                                       recorded, by endpoint) and web-api-shapes.json
 *   npm run api:shapes -- --update      pin the shapes in tests/fixtures/web-api-shapes.json;
 *                                       a breaking change is written only when the
 *                                       fixture's `breaking` list names it
 *
 * Both run the test, which makes the real responses over a seeded home.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const env = { ...process.env };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--update") env.TOMO_API_SHAPES_UPDATE = "1";
  else if (args[i] === "--out" && args[i + 1]) env.TOMO_API_SHAPES_OUT = resolve(args[++i]);
  else {
    console.error("usage: npm run api:shapes -- [--update] [--out <dir>]");
    process.exit(2);
  }
}
if (!env.TOMO_API_SHAPES_UPDATE && !env.TOMO_API_SHAPES_OUT) {
  console.error("usage: npm run api:shapes -- [--update] [--out <dir>]");
  process.exit(2);
}
const run = spawnSync("npx", ["vitest", "run", "tests/web-api-shapes.test.ts"], { stdio: "inherit", env });
process.exit(run.status ?? 1);
