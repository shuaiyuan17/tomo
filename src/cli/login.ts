import { Command } from "commander";
import { loginOpenaiCommand } from "./login-openai.js";

/**
 * `tomo login`: sign Tomo in to Claude from a terminal on this Mac. The same
 * login the `/login` DM command makes, for anyone who has no DM to send it
 * from (a web-only setup) or whose DM login keeps failing.
 */
export interface LoginDeps {
  authMethod: () => string;
  login: () => boolean;
  runningPid: () => number | null;
  out: (line: string) => void;
  err: (line: string) => void;
}

export function runLogin(deps: LoginDeps): number {
  if (deps.authMethod() === "api-key") {
    deps.out("Tomo is set to use an Anthropic API key (in config.json, or ANTHROPIC_API_KEY in this terminal), so it needs no Claude login. Change that in `tomo config` → Anthropic authentication.");
    return 0;
  }
  if (!deps.login()) {
    deps.err("Claude login did not finish. Run `tomo login` to try again.");
    return 1;
  }
  deps.out(deps.runningPid() !== null
    ? "Logged in to Claude. Run `tomo restart` so the running Tomo uses it."
    : "Logged in to Claude. Start Tomo with `tomo start`.");
  return 0;
}

export const loginCommand = new Command("login")
  .description("Sign Tomo in to Claude (opens a browser)")
  // `tomo login openai` is its own command; `tomo login` alone is still the Claude login below.
  .addCommand(loginOpenaiCommand)
  .action(async () => {
    const { config } = await import("../config.js");
    const { runInteractiveClaudeLogin } = await import("./init-setup.js");
    const { getRunningPid } = await import("./status-info.js");
    process.exit(runLogin({
      authMethod: () => config.auth.method,
      login: runInteractiveClaudeLogin,
      runningPid: () => getRunningPid(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    }));
  });
