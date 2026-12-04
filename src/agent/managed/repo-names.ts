/**
 * Names for cloud tasks' GitHub repositories: the list's keys, the keychain
 * items their tokens are kept under, branch names. No imports: config.ts
 * reads the list with these.
 */

/** One repository on the owner's list (`managedAgents.repos["owner/name"]`). */
export interface ManagedRepoEntry {
  /** read (default): clone only. write: the task may push branches under its own prefix, and open pull requests. */
  access: "read" | "write";
  /** The keychain item (credential broker name) holding its token. Default: github-<owner>-<name>. */
  credential?: string;
  /** write only: skip the check that the default branch is protected. */
  allowUnprotected?: boolean;
}

/** `owner/name`, as GitHub allows them. */
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const CREDENTIAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

/** Where its token is kept: the entry's own name, else github-<owner>-<name>; undefined when that name won't do. */
export function repoCredentialName(key: string, entry: Pick<ManagedRepoEntry, "credential">): string | undefined {
  if (entry.credential) return entry.credential;
  const name = `github-${key.replace("/", "-")}`.replace(/[^a-z0-9._-]/g, "-");
  return CREDENTIAL_RE.test(name) ? name : undefined;
}
