/** Pure, so anything can import it. Narrow names: they are interpolated into `security` commands and shown in prompts. */
export const CREDENTIAL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REF_PREFIX = "secret://";

/** The keychain service every broker item is stored under (the account is the name). */
export const KEYCHAIN_SERVICE = "tomo-credential-broker";

export function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME_RE.test(name);
}

export function secretRefFor(name: string): string {
  return `${REF_PREFIX}${name}`;
}

/** For a Bash substitution: the value reaches argv or stdin, never the command text or transcript. */
export function keychainReadCommand(name: string): string {
  return `security find-generic-password -s ${KEYCHAIN_SERVICE} -a ${name} -w`;
}

export const CREDENTIAL_TOOL_NAMES = ["request_credential"] as const;
