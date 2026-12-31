import { Command } from "commander";
import type { SubscriptionProfiles } from "../auth.js";
import { errorMessage } from "../error-text.js";
import { loginOpenaiCommand } from "./login-openai.js";

/**
 * `tomo login`: sign Tomo in to Claude from a terminal on this Mac. The same
 * login the `/login` DM command makes, for anyone who has no DM to send it
 * from (a web-only setup) or whose DM login keeps failing.
 */
export interface LoginDeps {
  authMethod: () => string;
  profiles?: SubscriptionProfiles;
  login: (profile?: SubscriptionProfiles[number]) => boolean;
  runningPid: () => number | null;
  out: (line: string) => void;
  err: (line: string) => void;
}

export function runLogin(deps: LoginDeps, name?: string): number {
  const profile = deps.profiles?.find((p) => p.name === name);
  if ((name !== undefined || deps.profiles) && !profile) {
    deps.err(deps.profiles
      ? `Choose a configured Claude account using tomo login --profile <name>. Available: ${deps.profiles.map((p) => p.name).join(", ")}.`
      : "No Claude subscription profiles are enabled. Check Anthropic authentication in tomo config.");
    return 1;
  }
  if (deps.authMethod() === "api-key") {
    deps.out("Tomo is set to use an Anthropic API key (in config.json, or ANTHROPIC_API_KEY in this terminal), so it needs no Claude login. Change that in `tomo config` → Anthropic authentication.");
    return 0;
  }
  if (!deps.login(profile)) {
    deps.err("Claude login did not finish. Run `tomo login` to try again.");
    return 1;
  }
  if (profile) {
    deps.out(`Signed in to Claude profile ${profile.name}. Check your accounts with /usage in Tomo.`);
    return 0;
  }
  deps.out(deps.runningPid() !== null
    ? "Logged in to Claude. Run `tomo restart` so the running Tomo uses it."
    : "Logged in to Claude. Start Tomo with `tomo start`.");
  return 0;
}

export const loginCommand = new Command("login")
  .description("Sign Tomo in to Claude (opens a browser)")
  .option("--profile <name>", "Sign in to this configured subscription profile")
  // `tomo login openai` is its own command; `tomo login` alone is still the Claude login below.
  .addCommand(loginOpenaiCommand)
  .action(async (options: { profile?: string }) => {
    const { config } = await import("../config.js");
    const { runInteractiveClaudeLogin } = await import("./init-setup.js");
    const { subscriptionProfileEnv } = await import("../agent/subscription-profiles.js");
    const { getRunningPid } = await import("./status-info.js");
    const { claudeMissing } = await import("../agent/claude-login.js");
    if (config.auth.method !== "api-key" && claudeMissing()) {
      const { installClaude } = await import("../agent/claude-install.js");
      console.log("Downloading Claude Code (about 160 MB) ...");
      try {
        await installClaude();
      } catch (err) {
        console.error(`Claude Code could not be downloaded: ${errorMessage(err)}. Run \`tomo login\` to try again.`);
        process.exit(1);
      }
    }
    process.exit(runLogin({
      authMethod: () => config.auth.method,
      profiles: config.auth.profiles,
      login: (profile) => runInteractiveClaudeLogin(profile && subscriptionProfileEnv(profile)),
      runningPid: () => getRunningPid(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    }, options.profile));
  });
