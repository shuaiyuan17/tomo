/**
 * SPIKE: connect a provider account (default: OpenAI, "Sign in with ChatGPT" by device code) to the
 * state directory `spike-opencode.ts` uses. The credential is stored in that directory's sessions.db only.
 *
 *   <node 24+> --import tsx scripts/spike-opencode-login.ts --state <dir> [--integration openai] [--method <substring of label>] [--list]
 *
 * Prints the URL and code, then waits until the sign-in is completed (or fails).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const stateDir = resolve(arg("--state") ?? join(repoRoot, ".spike-opencode"));
const integrationID = arg("--integration") ?? "openai";
const wanted = (arg("--method") ?? "device").toLowerCase();

for (const [name, dir] of Object.entries({ HOME: "home", XDG_DATA_HOME: "xdg/data", XDG_CONFIG_HOME: "xdg/config", XDG_CACHE_HOME: "xdg/cache", XDG_STATE_HOME: "xdg/state" })) {
  mkdirSync(join(stateDir, dir), { recursive: true });
  process.env[name] = join(stateDir, dir);
}
const opencodeDir = join(stateDir, "opencode");
const workspace = join(stateDir, "workspace");
for (const dir of [join(opencodeDir, "config"), workspace]) mkdirSync(dir, { recursive: true });

const { OpenCode } = await import("@opencode/sdk");
const host: any = await OpenCode.create({
  database: { path: join(opencodeDir, "sessions.db") },
  config: { directory: join(opencodeDir, "config"), project: false, claude: false, content: JSON.stringify({ update: "disable", share: "disabled" }) },
  instructions: { claude: false },
  fs: { filewatcher: false },
});
const location = { location: { directory: workspace } };
try {
  let integration;
  for (let i = 0; i < 40 && !integration; i++) {
    integration = (await host.integration.list(location)).data.find((one: { id: string }) => one.id === integrationID);
    if (!integration) await new Promise((r) => setTimeout(r, 250));
  }
  if (!integration) throw new Error(`no integration "${integrationID}"`);
  if (process.argv.includes("--list")) {
    console.log(JSON.stringify(integration, null, 2));
  } else {
    // Several methods may be offered at once (comma-separated label substrings); the first to finish wins.
    const attempts = [];
    for (const want of wanted.split(",")) {
      const method = integration.methods.find((m: { type: string; label: string }) => m.type === "oauth" && m.label.toLowerCase().includes(want.trim()));
      if (!method) throw new Error(`no oauth method matching "${want}": ${integration.methods.map((m: { label?: string }) => m.label ?? "").join(" | ")}`);
      const attempt = (await host.integration.oauth.connect({ integrationID, methodID: method.id, ...location })).data;
      attempts.push({ label: method.label, id: attempt.id ?? attempt.attemptID, url: attempt.url, instructions: attempt.instructions });
      console.log(`METHOD: ${method.label}\nURL: ${attempt.url}\n${attempt.instructions ?? ""}\n`);
    }
    if (arg("--out")) writeFileSync(arg("--out")!, JSON.stringify({ attempts, at: new Date().toISOString() }, null, 2));
    const deadline = Date.now() + Number(arg("--wait-min") ?? 30) * 60_000;
    let finished = false;
    while (!finished && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      for (const attempt of attempts) {
        const status = (await host.integration.oauth.status({ integrationID, attemptID: attempt.id, ...location })).data;
        if (status.status === "pending") continue;
        console.log(`RESULT (${attempt.label}): ${JSON.stringify(status).slice(0, 300)}`);
        if (status.status !== "failed" && status.status !== "error") finished = true;
        else attempts.splice(attempts.indexOf(attempt), 1);
        break;
      }
      if (attempts.length === 0) break;
    }
    if (!finished) console.log("RESULT: no sign-in completed");
  }
} finally {
  await host.close();
}
