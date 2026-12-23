import * as p from "@clack/prompts";
import { parsePushSettings, RELAY_CREDENTIAL, splitRelayLine } from "../../config/push.js";
import { KeychainBackend, type CredentialBackend } from "../../credentials/store.js";
import { checkRelay } from "../../push/relay.js";
import { loadConfig, saveConfig } from "./shared.js";

/**
 * Take the line a relay's owner hands out (`https://<relay>#<key>`): checked
 * with the relay, then the key to the keychain and the address to config.json.
 * Undefined when saved, else why not.
 */
export async function saveRelay(line: string, keys: Pick<CredentialBackend, "put"> = new KeychainBackend()): Promise<string | undefined> {
  const parsed = splitRelayLine(line);
  if (!parsed) return "That is not a relay line. It looks like https://relay.example.com#tpk_…";
  const checked = await checkRelay(parsed.relay, parsed.key);
  if (checked === "refused") return "The relay does not accept this key. Nothing was saved.";
  if (checked === "unreachable") return "The relay could not be reached. Nothing was saved.";
  try {
    await keys.put(RELAY_CREDENTIAL, `${parsed.relay}#${parsed.key}`);
  } catch {
    return "The key could not be saved to the keychain. Nothing was changed.";
  }
  const cfg = loadConfig();
  cfg.push = { ...(cfg.push as object | undefined), relay: parsed.relay };
  saveConfig(cfg);
  return undefined;
}

/** Config `push.relay`: the relay that passes notifications on to Tomo for iOS. */
export async function configPush(): Promise<void> {
  const cfg = loadConfig();
  const { relay } = parsePushSettings(cfg.push);
  p.log.info(relay ? `Push relay: ${relay}` : "Push relay: not set");
  p.log.message(
    "Tomo for iOS can show a notification for what Tomo sends you while you use the app or the web UI. " +
    "It goes through a relay, which sees only encrypted text. After this, turn notifications on in the app's settings.",
  );
  const choice = await p.select({
    message: "What would you like to do?",
    options: [
      { value: "set", label: relay ? "Change the relay" : "Set the relay", hint: "paste the line you were given" },
      ...(relay ? [{ value: "off", label: "Turn push off", hint: "messages go to your chat again" }] : []),
      { value: "back", label: "Back" },
    ],
  });
  if (choice === "off") {
    delete cfg.push;
    saveConfig(cfg);
    p.log.success("Push is off");
    return;
  }
  if (choice !== "set") return;
  const line = await p.password({ message: "Paste the relay line (https://…#tpk_…)" });
  if (p.isCancel(line)) return;
  const spinner = p.spinner();
  spinner.start("Checking with the relay");
  const problem = await saveRelay(line);
  spinner.stop(problem ?? "The relay accepts the key");
  if (problem === undefined) p.log.success("Push relay saved");
}
