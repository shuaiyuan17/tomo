import { mkdirSync } from "node:fs";
import { acquireMaintenanceLock, maintenanceLockPath } from "../db/lock.js";
import { isRecord, isUnknownArray } from "../is-record.js";
import { ownerSessionKey, type OwnerConfig } from "../owner.js";
import { isProviderModelId } from "../runtime/model-ref.js";
import { acquireOpencodeLock, installOpencodeRuntime, opencodeDataDir, opencodeRuntimeDir, opencodeRuntimeStatus, opencodeStateDir } from "../runtime/opencode/install.js";
import type { openLoginHost } from "../runtime/opencode/index.js";
import { sleep } from "../sleep.js";
import type { InitPromptPort } from "./init-setup.js";
import { openInBrowser, takeSignInLocks } from "./login-openai.js";
import { OPENCODE_INSTALL_NOTE, runInstall } from "./runtime.js";

type Provider = "google" | "openai";
type Login = Awaited<ReturnType<typeof openLoginHost>>;

export async function ensureRuntime(p: InitPromptPort, home: string, install = installOpencodeRuntime): Promise<boolean> {
  const status = opencodeRuntimeStatus(home);
  if (status.state === "installed") return true;
  p.log.info(OPENCODE_INSTALL_NOTE);
  const yes = await p.confirm({ message: "Install the required OpenCode runtime now?", initialValue: true });
  if (yes !== true) return false;
  p.log.info("Installing OpenCode…");
  // The installer takes its lock before the rest of init creates the private home.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  await install(home, { run: runInstall });
  return true;
}

async function connect(p: InitPromptPort, provider: Provider, { host, directory }: Login, openUrl: (url: string) => void): Promise<boolean> {
  const sdk = await import("../runtime/opencode/index.js");
  const io = { sleep, now: Date.now, out: (line: string) => console.log(line) };
  if (provider === "openai") {
    if ((await sdk.openaiSignIns(host, directory, io)).some((s) => !s.needsAuth)) return true;
    const mode = await p.select({ message: "Sign in to ChatGPT", options: [
      { value: "browser", label: "Open a link on this machine" },
      { value: "device", label: "Use a code on another device" },
    ] });
    if (p.isCancel(mode)) return false;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    process.once("SIGINT", cancel);
    try {
      const result = await sdk.runOpenaiLogin(host, directory, { device: mode === "device" }, { ...io, openUrl, signal: abort.signal });
      if (result.outcome === "cancelled") return false;
      if (result.outcome !== "complete") throw new Error("ChatGPT sign-in did not finish");
      return true;
    } finally {
      process.off("SIGINT", cancel);
    }
  }
  if (await sdk.hasGoogleKey(host, directory, io)) {
    const reuse = await p.confirm({ message: "Use the saved Gemini API key? (No: enter a new one)", initialValue: true });
    if (p.isCancel(reuse)) return false;
    if (reuse) return true;
  }
  p.note([
    "Create a key at https://aistudio.google.com/apikey in the project linked to your credits.",
    "Google may charge for usage beyond your credits. Check billing before chatting.",
    "OpenCode saves the key locally in ~/.tomo/data/opencode/state as soon as you submit it.",
  ].join("\n"), "Gemini API billing");
  for (;;) {
    const answer = await p.password({ message: "Gemini API key" });
    if (p.isCancel(answer)) return false;
    if (answer.trim()) {
      await host.integration.connect.key({ location: { directory }, integrationID: "google", key: answer.trim() });
      p.log.success("Gemini key saved, not tested yet. Google checks it on your first message; if it is refused, the reply says why and what to do.");
      return true;
    }
    p.log.warn("Enter a key or press Ctrl-C to cancel.");
  }
}

export async function chooseOpencodeModel(p: InitPromptPort, provider: Provider, login: Login, openUrl = openInBrowser): Promise<string | null> {
  if (!await connect(p, provider, login, openUrl)) return null;
  // The embedded host publishes its model catalog asynchronously after sign-in.
  const deadline = Date.now() + 20_000;
  do {
    const { data } = await login.host.model.list({ location: { directory: login.directory } });
    const models = data.filter((m) => m.providerID === provider && isProviderModelId(provider + "/" + m.id)
      && (provider === "google" ? m.id.startsWith("gemini-") : m.id.startsWith("gpt-")));
    if (models.length) {
      const preferred = provider === "google" ? "gemini-flash-latest" : "gpt-6.1-sol";
      models.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
      const model = await p.select({ message: "Model for your private chat", options: models.map(({ id }) => ({
        value: provider + "/" + id, label: id,
        ...(id === "gemini-flash-latest" ? { hint: "Flash · lower cost" } : {}),
      })) });
      return p.isCancel(model) ? null : model;
    }
    await sleep(150);
  } while (Date.now() < deadline);
  throw new Error("No matching models");
}

export async function setupOpencode(p: InitPromptPort, provider: Provider, home: string): Promise<string | null> {
  p.log.info("OpenCode runs your private chat. It has no skills or external MCP servers.");
  if (!await ensureRuntime(p, home)) return null;
  const sdk = await import("../runtime/opencode/index.js");
  const locks = takeSignInLocks({
    maintenanceLock: () => acquireMaintenanceLock(maintenanceLockPath(home)),
    lock: () => acquireOpencodeLock(home),
    scrub: sdk.withoutSecrets,
  }, "OpenCode");
  if ("refusal" in locks) throw new Error(locks.refusal);
  let login: Login | undefined;
  try {
    p.log.info("Loading OpenCode…");
    login = await sdk.openLoginHost({ runtimeDir: opencodeRuntimeDir(home), dataDir: opencodeDataDir(home), stateDir: opencodeStateDir(home) });
    return await chooseOpencodeModel(p, provider, login);
  } catch {
    // A provider error may echo the submitted key.
    throw new Error(provider === "google"
      ? "OpenCode could not load Gemini. This is not about your key, which Google checks on your first message. Check your internet connection and run `tomo init` again."
      : "OpenCode could not sign in to ChatGPT or list its models. Run `tomo init` again and finish the sign-in.");
  } finally {
    await login?.host.close().catch(() => {});
    locks.lock.release();
    locks.maintenance.release();
  }
}

type Config = Record<string, unknown>;
function section(value: unknown): Config {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("Invalid provider settings in config.json");
  return value;
}

/** The OpenCode model the owner's private chat is set to; undefined when it is on Claude. */
export function privateProviderModel(config: Config | undefined, owner: OwnerConfig | undefined): string | undefined {
  const overrides = config?.sessionModelOverrides;
  const selected = owner && isRecord(overrides) ? overrides[ownerSessionKey(owner)] : undefined;
  return typeof selected === "string" && isProviderModelId(selected) ? selected : undefined;
}

/** What tasks run on when they name no model, as config.json has it. */
export function taskModel(config: Config | undefined): string | undefined {
  const model = isRecord(config?.subsessions) ? config.subsessions.defaultModel : undefined;
  return typeof model === "string" ? model : undefined;
}

export function withTaskModel(config: Config, model: string): Config {
  return { ...config, subsessions: { ...section(config.subsessions), defaultModel: model } };
}

export function withoutTaskModel(config: Config): Config {
  const subsessions = { ...section(config.subsessions) };
  delete subsessions.defaultModel;
  return { ...config, subsessions };
}

/** What a private chat on `model` leaves on Claude, and what to do about each. `tasks`: `subsessions.defaultModel`, when set; `claude`: false only when there is no login. */
export function explainClaudeOnly(p: InitPromptPort, model: string, tasks: string | undefined, claude: boolean): void {
  const rollups = "Daily and weekly conversation roll-ups and memory upkeep: they run only while your private chat is on Claude.";
  if (claude) {
    p.note([
      `Your private chat runs on ${model}. ${tasks ? `Tasks run on ${tasks} (subsessions.defaultModel in config.json).` : "Tasks run on your Claude login."}`,
      "Group chats, spaces and the nightly memory check use your Claude login too.",
      "",
      "Off with this choice:",
      `  • ${rollups}`,
    ].join("\n"), "What still uses Claude");
    return;
  }
  p.note([
    `Your private chat${tasks === model ? " and its tasks run" : " runs"} on ${model}. Reminders and scheduled jobs in it do too.`,
    ...(tasks !== undefined && tasks !== model
      ? [`Tasks are set to ${tasks} (subsessions.defaultModel in config.json)${isProviderModelId(tasks) ? "" : ", which needs Claude"}. Setup left that as it was.`] : []),
    "",
    "These need Claude and do not work yet:",
    "  • Group chats. Without Claude: turn them on in `tomo config` → Group chats, set",
    "    runtimes.opencode.groups to true in ~/.tomo/config.json, restart, then send",
    `    /model ${model} in the group.`,
    "  • Spaces (web UI). Without Claude: pick this model in the space's model menu.",
    "  • The nightly memory check. It is skipped until you run `tomo login`.",
    `  • ${rollups}`,
    "",
    "To get all of them: stop Tomo, run `tomo init` and choose Claude.",
  ].join("\n"), "Without a Claude login");
}

export function withPrivateModel(config: Config, owner: OwnerConfig, model: string | undefined): Config {
  const key = ownerSessionKey(owner);
  const overrides = { ...section(config.sessionModelOverrides) };
  if (!model) {
    const selected = overrides[key];
    if (typeof selected !== "string" || !isProviderModelId(selected)) return config;
    delete overrides[key];
    return { ...config, sessionModelOverrides: overrides };
  }
  const runtimes = section(config.runtimes);
  const runtime = section(runtimes.opencode);
  const models = runtime.models === undefined ? [] : runtime.models;
  if (!isUnknownArray(models) || !models.every((m): m is string => typeof m === "string" && isProviderModelId(m))) {
    throw new Error("Fix runtimes.opencode.models in config.json first.");
  }
  return {
    ...config,
    runtimes: { ...runtimes, opencode: { ...runtime, enabled: true, models: [...new Set([...models, model])] } },
    sessionModelOverrides: { ...overrides, [key]: model },
  };
}
