import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const CODEX_CHATGPT_AUTH_ARGS = ["-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'] as const;

interface CodexLoginHome { root: string; cwd: string; env: NodeJS.ProcessEnv }

/** Both the quota probe and the owner's turn run the official CLI with exactly this login and environment. */
export async function withCodexLoginHome<T>(run: (home: CodexLoginHome) => Promise<T>): Promise<T | null> {
  const source = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  // A keyring-only login cannot be carried to an isolated CODEX_HOME. No one reads the credential here.
  if (!await stat(source).then((s) => s.isFile(), () => false)) return null;
  const root = await mkdtemp(join(tmpdir(), "tomo-codex-chat-"));
  try {
    const privateHome = join(root, "codex");
    const cwd = join(root, "chat");
    await Promise.all([mkdir(privateHome, { mode: 0o700 }), mkdir(cwd, { mode: 0o700 })]);
    // Native file-backed auth resolves the credential symlink before locking/refreshing.
    // Keep user instructions, configured providers, hooks and alternate authentication out.
    await symlink(source, join(privateHome, "auth.json"));
    return await run({ root, cwd, env: { PATH: process.env.PATH, LANG: "C", HOME: root, TMPDIR: root, CODEX_HOME: privateHome } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
