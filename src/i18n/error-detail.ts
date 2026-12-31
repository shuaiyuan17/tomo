import { shortErrorMessage } from "../error-text.js";
import { FileLockTimeoutError } from "../file-lock.js";
import { TodoStoreConflictError, TodoStoreReadError } from "../todos/store.js";
import { RewindError } from "../agent/session-rewind.js";
import { ClaudeInstallError } from "../agent/claude-install.js";
import { ClaudeLoginError } from "../agent/claude-login.js";
import { McpLoginError } from "../mcp/oauth.js";
import { McpOAuthError } from "../mcp/oauth-errors.js";
import { ownerLocale, ownerT, type Locale, type OwnerT, type OwnerText } from "./index.js";

/** Our own failures carry a kind and are translated; anyone else's words are shown as written. OAuth providers' never get here. */
export function errorDetail(err: unknown, locale: Locale = ownerLocale()): string {
  const t = ownerT("errors", locale);
  if (err instanceof FileLockTimeoutError) {
    return err.holderPid === null
      ? t("lockTimeout", { path: err.path, ms: err.timeoutMs })
      : t("lockTimeoutHeld", { path: err.path, ms: err.timeoutMs, pid: err.holderPid });
  }
  if (err instanceof TodoStoreReadError) return t("todoStore.read", { path: err.path, detail: err.detail });
  if (err instanceof TodoStoreConflictError) return t("todoStore.conflict", { path: err.path });
  if (err instanceof RewindError) return rewindText(t, err);
  if (err instanceof ClaudeLoginError) return claudeLoginText(t, err);
  if (err instanceof ClaudeInstallError) return claudeInstallText(t, err);
  if (err instanceof McpLoginError) return mcpLoginText(t, err);
  if (err instanceof McpOAuthError) return mcpOAuthReason(t, err);
  return shortErrorMessage(err);
}

function rewindText(t: OwnerT<"errors">, err: RewindError): string {
  const failure = err.failure;
  switch (failure.kind) {
    case "usage": return t("rewind.usage");
    case "invalid_session": return t("rewind.invalidSession");
    case "changed": return t("rewind.changed");
    case "writing": return t("rewind.writing");
    case "kept_changing": return t("rewind.keptChanging");
    case "unreadable": return t("rewind.unreadable");
    case "too_few": return t("rewind.tooFew", { count: failure.count });
    case "boundary": return t("rewind.boundary");
    case "no_completed_turn": return t("rewind.noCompletedTurn");
    case "branch_not_removed": return t("rewind.branchNotRemoved");
    case "stopping": return t("rewind.stopping");
    case "no_conversation": return t("rewind.noConversation");
    case "in_progress": return t("rewind.inProgress");
  }
}

function claudeLoginText(t: OwnerT<"errors">, err: ClaudeLoginError): string {
  const failure = err.failure;
  switch (failure.kind) {
    case "not_downloaded": return t("login.notDownloaded");
    case "other_owner_in_progress": return t("login.otherOwnerInProgress");
    case "expired": return t("login.expired");
    case "submit_failed": return t("login.submitFailed", { detail: failure.detail });
    case "start_failed": return t("login.startFailed", { detail: failure.detail });
    case "exited": return failure.signal
      ? t("login.exitedSignal", { signal: failure.signal })
      : t("login.exitedCode", { code: failure.code ?? "unknown" });
    case "none_waiting": return t("login.noneWaiting");
    case "other_owner": return t("login.otherOwner");
    case "verifying": return t("login.verifying");
    case "invalid_code": return t("login.invalidCode");
    case "state_mismatch": return t("login.stateMismatch");
    case "cancelled": return t("login.cancelled");
    case "stopped": return t("login.stopped");
    case "verification_failed": return failure.detail
      ? t("login.verificationFailedDetail", { detail: failure.detail })
      : t("login.verificationFailed");
  }
}

function claudeInstallText(t: OwnerT<"errors">, err: ClaudeInstallError): string {
  const failure = err.failure;
  switch (failure.kind) {
    case "untrusted": return t("claudeInstall.untrusted", { check: failure.check });
    case "unreachable": return t("claudeInstall.unreachable", { detail: failure.detail });
    case "disk_full": return t("claudeInstall.diskFull");
  }
}

function mcpLoginText(t: OwnerT<"errors">, err: McpLoginError): string {
  switch (err.kind) {
    case "unknown_server": return t("mcpLogin.unknownServer", { server: err.server });
    case "no_oauth": return t("mcpLogin.noOAuth", { server: err.server });
    case "no_headers": return t("mcpLogin.noHeaders", { server: err.server });
    case "not_interactive": return t("mcpLogin.notInteractive", { server: err.server });
  }
}

function mcpOAuthReason(t: OwnerT<"errors">, err: McpOAuthError): string {
  switch (err.kind) {
    case "access_denied": return t("mcpOAuth.accessDenied");
    case "invalid_client": return t("mcpOAuth.invalidClient");
    case "invalid_grant": return t("mcpOAuth.invalidGrant");
    case "invalid_scope": return t("mcpOAuth.invalidScope");
    case "request_refused": return t("mcpOAuth.requestRefused");
    case "unavailable": return t("mcpOAuth.unavailable");
    case "discovery_failed": return t("mcpOAuth.discoveryFailed");
    case "issuer_mismatch": return t("mcpOAuth.issuerMismatch");
    case "pkce_unsupported": return t("mcpOAuth.pkceUnsupported");
    case "provider_changed": return t("mcpOAuth.providerChanged");
    case "client_registration": return t("mcpOAuth.clientRegistration");
    case "bad_response": return t("mcpOAuth.badResponse");
    case "bad_callback": return t("mcpOAuth.badCallback");
    case "callback_issuer_missing": return t("mcpOAuth.callbackIssuerMissing");
    case "callback_issuer_mismatch": return t("mcpOAuth.callbackIssuerMismatch");
    case "timed_out": return t("mcpOAuth.timedOut");
    case "callback_listener": return t("mcpOAuth.callbackListener");
    case "token_store": return t("mcpOAuth.tokenStore");
    case "link_not_sent": return t("mcpOAuth.linkNotSent");
    case "incomplete": return t("mcpOAuth.incomplete");
    case "other": return t("mcpOAuth.other");
  }
}

/** What the owner can do about a failed MCP sign-in, a line to put under the reason. */
export function mcpOAuthNextStep(err: McpOAuthError, server: string, locale: Locale = ownerLocale()): OwnerText {
  const t = ownerT("errors", locale);
  switch (err.kind) {
    case "invalid_client": return t("mcpOAuthNext.client", { server });
    case "unavailable": return t("mcpOAuthNext.later", { server });
    case "issuer_mismatch":
    case "pkce_unsupported": return t("mcpOAuthNext.provider", { server });
    case "provider_changed": return t("mcpOAuthNext.providerChanged", { server });
    case "callback_issuer_missing": return t("mcpOAuthNext.wholeAddress", { server });
    case "token_store": return t("mcpOAuthNext.tokenStore", { server });
    case "invalid_scope":
    case "request_refused":
    case "discovery_failed":
    case "client_registration":
    case "callback_listener": return t("mcpOAuthNext.settings", { server });
    case "access_denied":
    case "invalid_grant":
    case "bad_response":
    case "bad_callback":
    case "callback_issuer_mismatch":
    case "timed_out":
    case "link_not_sent":
    case "incomplete":
    case "other": return t("mcpOAuthNext.login", { server });
  }
}
