/**
 * Names for cloud tasks' GitHub repositories: the list's keys, the keychain
 * items their tokens are kept under, branch names. No imports: the config
 * (config/managed-agents.ts) reads the list with these.
 */

/** One repository on the owner's list (`managedAgents.repos["owner/name"]`). */
export interface ManagedRepoEntry {
  /** read (default): clone only. write: the task may also have Tomo commit to its own branch (push_branch) and open a pull request (open_pr). */
  access: "read" | "write";
  /** The keychain item holding its read-only token (the one the sandbox clones with). Default: github-<owner>-<name>-read. */
  readCredential?: string;
  /** write: the keychain item holding its read-and-write token (kept on this machine). Default: github-<owner>-<name>-write. */
  writeCredential?: string;
}

/** `owner/name`, as GitHub allows them. */
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const CREDENTIAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A branch name Tomo will hand to the platform or to GitHub. */
export function validBranchName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(name)
    && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") && !name.endsWith(".lock")
    && !name.includes("..") && !name.includes("//") && !name.split("/").some((part) => part.startsWith("."));
}

/** The list's key for a repository (case-insensitive, as GitHub is), or undefined when it is not `owner/name`. */
export function repoKey(repo: string): string | undefined {
  const trimmed = repo.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/$/, "");
  if (!REPO_RE.test(trimmed)) return undefined;
  const [, name] = trimmed.split("/");
  if (name === "." || name === "..") return undefined;
  return trimmed.toLowerCase();
}

/** Where a repository's read-only (`read`) or read-and-write (`write`) token is kept; undefined when the default name won't do. */
export function repoCredentialName(key: string, entry: Pick<ManagedRepoEntry, "readCredential" | "writeCredential">, kind: "read" | "write"): string | undefined {
  const own = kind === "read" ? entry.readCredential : entry.writeCredential;
  if (own) return own;
  const name = `github-${key.replace("/", "-")}-${kind}`.replace(/[^a-z0-9._-]/g, "-");
  return CREDENTIAL_RE.test(name) ? name : undefined;
}
