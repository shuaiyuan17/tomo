import type { ReplyTarget } from "./sessions/types.js";
import type { SessionStore } from "./sessions/store.js";
import {
  dmIdentityFromSessionKey,
  extractImessageIdentifier,
  isDmSessionKey,
  isGroupSessionKey,
  legacySessionKeysForBinding,
  rawSessionKey,
  replyTargetFromRawSessionKey,
  spaceIdFromSessionKey,
} from "./sessions/keys.js";
import { SummonStore } from "./sessions/summon-store.js";
import type { UnsavedReason } from "./sessions/keyed-json-file.js";
import { log } from "./logger.js";
import { isDmAllowlistEntry, isOwnerHandle, ownerBindings, ownerSessionKey, OWNER_CHANNELS, type OwnerConfig } from "./owner.js";

const NON_IMESSAGE_DM_GUID_RE = /^(?:SMS|RCS);-;/i;

export interface SessionResolution {
  sessionKey: string;
  replyTarget: ReplyTarget;
  /** The owner's name when the message routed to the owner's dm: session. */
  identityName?: string;
}

/** Admission and session routing for the single owner (root AGENTS.md, "Session keys and the owner"). Replies go where the owner last wrote. */
export class OwnerRouter {
  private allowlists: Record<string, Set<string>>;
  /**
   * At most once per lapsed summon. `notifyGroup` only when found while routing
   * a real group message, the one path that posts the group's notice.
   */
  onSummonExpired?: (channelName: string, chatId: string, identityName: string, notifyGroup: boolean) => void;
  /** Is there a space under this `space:` key? None until the Agent wires its store. */
  spaceExists: (spaceKey: string) => boolean = () => false;

  constructor(
    private readonly ownerConfig: OwnerConfig | undefined,
    private sessions: SessionStore,
    channelAllowlists: Record<string, string[]>,
    // Groups temporarily routed to the owner's dm: session via /summon, keyed
    // by raw "<channel>:<chatId>". Defaults to in-memory (tests).
    private summons: SummonStore = new SummonStore(null),
    // Performs the one-time adoption of a legacy per-channel session. The
    // Agent passes one that also moves the session's cron jobs and model
    // override (OwnerAdoption.adoptLegacySession); the default only re-keys.
    private readonly adopt: (from: string, to: string) => void = (from, to) => sessions.migrateSessionKey(from, to),
    // Asked per group message: a summon its policy no longer allows ends
    // there. Without one, none is allowed.
    private readonly summonAllowed: (groupKey: string) => boolean = () => false,
  ) {
    // Group allowlists. DM entries are kept in the set but never consulted:
    // only the owner's DMs are answered (see isAllowed).
    this.allowlists = {};
    for (const [ch, list] of Object.entries(channelAllowlists)) {
      this.allowlists[ch] = new Set(list);
    }
  }

  owner(): OwnerConfig | undefined {
    return this.ownerConfig;
  }

  private isOwnSpace(chatId: string): boolean {
    return spaceIdFromSessionKey(chatId) !== undefined && this.spaceExists(chatId);
  }

  ownerSessionKey(): string | undefined {
    return this.ownerConfig ? ownerSessionKey(this.ownerConfig) : undefined;
  }

  /** True when this channel has an explicit (group) allowlist in config. */
  hasAllowlist(channelName: string): boolean {
    return this.allowlists[channelName] !== undefined;
  }

  /**
   * Fails closed. DM: only from an owner handle (allowlist DM entries are
   * ignored). Group: only when allowlisted. web: only the authenticated owner
   * pseudo-chat, or one of the owner's spaces (its `space:` key as the chat).
   */
  isAllowed(channelName: string, chatId: string): boolean {
    if (channelName === "web") return this.ownerConfig !== undefined && (chatId === "owner" || this.isOwnSpace(chatId));
    if (isGroupSessionKey(rawSessionKey(channelName, chatId))) {
      const allowlist = this.allowlists[channelName];
      if (!allowlist) return false;
      // A DM entry (a handle, a positive Telegram id) never admits a group,
      // nor a group-shaped GUID built around a handle ("any;+;+1555…"), or
      // an old DM entry would let a send or a message through as a group's.
      const groupEntry = (id: string): boolean => allowlist.has(id) && !isDmAllowlistEntry(channelName, id);
      if (groupEntry(chatId)) return true;
      // iMessage: a bare group identifier ("chat123…") matches the group under
      // any service prefix.
      if (channelName === "imessage") {
        const identifier = extractImessageIdentifier(chatId);
        if (identifier && groupEntry(identifier)) return true;
      }
      return false;
    }
    // SMS and RCS senders can be spoofed. Most GUIDs read "any;", so the imsg
    // channel also checks each row's service (ImsgChannel.rowOrigin).
    if (channelName === "imessage" && NON_IMESSAGE_DM_GUID_RE.test(chatId)) return false;
    return isOwnerHandle(this.ownerConfig, channelName, chatId);
  }

  /** Add a chatId to a channel's in-memory allowlist (after persisting to config). */
  addToAllowlist(channelName: string, chatId: string): void {
    let allowlist = this.allowlists[channelName];
    if (!allowlist) {
      allowlist = new Set();
      this.allowlists[channelName] = allowlist;
    }
    allowlist.add(chatId);
  }

  /** True when the owner has a handle bound on this channel. */
  hasBoundOwner(channelName: string): boolean {
    return ownerBindings(this.ownerConfig, channelName).length > 0;
  }

  /** Is this sender the owner on this channel? Fails closed (no owner: false).
   *  The single check behind owner-only commands and the pasted-OAuth-callback
   *  path. */
  isOwnerSender(channelName: string, senderId: string | undefined): boolean {
    return isOwnerHandle(this.ownerConfig, channelName, senderId);
  }

  /** Mark a group as summoned: its messages route to the owner's dm: session until dismissed. */
  summonGroup(channelName: string, chatId: string): void {
    if (!this.ownerConfig) return;
    // The store keeps the lowercased owner name, the value a legacy identity
    // summon holds, so a persisted one still resolves.
    this.summons.set(rawSessionKey(channelName, chatId), this.ownerConfig.name.toLowerCase());
    log.info({ channel: channelName, chatId }, "Group summoned to main session");
  }

  /** Hand a summoned group back to its own session. Returns false if it wasn't summoned. */
  dismissGroup(channelName: string, chatId: string): boolean {
    const dismissed = this.summons.delete(rawSessionKey(channelName, chatId));
    if (dismissed) log.info({ channel: channelName, chatId }, "Group dismissed back to group session");
    return dismissed;
  }

  /** Set when the last /summon or /dismiss is not on disk: it holds only until the daemon restarts. */
  summonsUnsaved(): UnsavedReason | undefined {
    return this.summons.unsavedReason();
  }

  /** The (lowercased) name whose main session currently owns this group, if summoned. */
  getSummonedIdentity(channelName: string, chatId: string): string | undefined {
    return this.resolveSummon(channelName, chatId, false);
  }

  /** A guard read of each summon's expiry (no group notice, no clock extended); false for non-dm keys. */
  hasActiveSummonInto(sessionKey: string): boolean {
    const identity = dmIdentityFromSessionKey(sessionKey);
    if (identity === undefined) return false;
    let active = false;
    for (const rawKey of this.summons.keys()) {
      const split = rawKey.indexOf(":");
      if (split <= 0) continue;
      // Every one is checked, not only up to the first hit: each lapsed
      // summon is noticed (and reported to its session) here.
      if (this.resolveSummon(rawKey.slice(0, split), rawKey.slice(split + 1), false) === identity) active = true;
    }
    return active;
  }

  /**
   * `touch` (real group traffic) resets the clock. A lapse always fires
   * `onSummonExpired`, but the group notice goes only on the routing path: a
   * guard read from a command must not post to the group.
   */
  private resolveSummon(channelName: string, chatId: string, touch: boolean): string | undefined {
    const rawKey = rawSessionKey(channelName, chatId);
    const { entry, expired } = this.summons.get(rawKey);
    if (expired) {
      log.info({ channel: channelName, chatId, identity: expired.identity }, "Summon expired after inactivity");
      this.onSummonExpired?.(channelName, chatId, expired.identity, touch);
      return undefined;
    }
    if (!entry) return undefined;
    if (touch) this.summons.touch(rawKey);
    return entry.identity;
  }

  resolve(channelName: string, chatId: string, isGroup: boolean): SessionResolution {
    const owner = this.ownerConfig;
    if (channelName === "web") {
      if (owner && !isGroup && this.isOwnSpace(chatId)) {
        return { sessionKey: chatId, replyTarget: { channelName: "web", chatId }, identityName: owner.name };
      }
      if (!owner || chatId !== "owner" || isGroup) throw new Error("Web messages require the configured owner DM");
      return {
        sessionKey: this.maybeMigrate(owner),
        replyTarget: { channelName: "web", chatId: "owner" },
        identityName: owner.name,
      };
    }
    // Summoned: the turn runs on the owner's session and replies to their DM;
    // the group is reached only by an explicit send_message.
    if (isGroup) {
      let summoned = this.resolveSummon(channelName, chatId, true);
      if (summoned && !this.summonAllowed(rawSessionKey(channelName, chatId))) {
        this.summons.delete(rawSessionKey(channelName, chatId));
        log.info({ channel: channelName, chatId }, "Ended a summon: the group's policy no longer allows one");
        summoned = undefined;
      }
      if (summoned) {
        const isOwners = owner !== undefined && summoned === owner.name.toLowerCase();
        const replyTarget = isOwners
          ? this.dmReplyTarget(ownerSessionKey(owner))
          : undefined;
        if (isOwners && replyTarget) {
          // /summon may be the owner's first interaction after an upgrade: run
          // the same one-time adoption as the DM path, or the summon would
          // capture a fresh empty dm: session.
          return { sessionKey: this.maybeMigrate(owner), replyTarget, identityName: summoned };
        }
        // Its output is promised private: with no private target, drop the summon.
        this.summons.delete(rawSessionKey(channelName, chatId));
        log.warn({ channel: channelName, chatId, identity: summoned }, "Dropped stale summon: no owner private reply target for it");
      }
      return {
        sessionKey: rawSessionKey(channelName, chatId),
        replyTarget: { channelName, chatId },
      };
    }

    if (!owner || !isOwnerHandle(owner, channelName, chatId)) {
      // Not reachable through the gates (isAllowed refuses non-owner DMs);
      // kept total so a caller that skips admission still gets a raw key
      // rather than the owner's session.
      return {
        sessionKey: rawSessionKey(channelName, chatId),
        replyTarget: { channelName, chatId },
      };
    }

    const sessionKey = ownerSessionKey(owner);
    // One-time adoption of a legacy per-channel session (see maybeMigrate).
    // If the adoption cannot be persisted right now, this is the legacy key:
    // the message still reaches its conversation, and it is retried later.
    const routedKey = this.maybeMigrate(owner);
    // Replies follow the owner: the channel they last wrote from.
    const replyTarget: ReplyTarget = { channelName, chatId };
    // Not while an adoption is deferred: a reply-target stub under the owner
    // key would count as "the owner key exists" and block the retry for good.
    if (routedKey === sessionKey) this.sessions.setReplyTarget(sessionKey, replyTarget);
    return { sessionKey: routedKey, replyTarget, identityName: owner.name };
  }

  getReplyTarget(sessionKey: string): ReplyTarget | undefined {
    return this.sessions.getReplyTarget(sessionKey);
  }

  /** For a cron before the owner ever wrote: first Telegram id, else first iMessage handle. Owner only; registry untouched. */
  deriveReplyTargetFromConfig(identityName: string): ReplyTarget | undefined {
    const owner = this.ownerConfig;
    if (!owner || owner.name.toLowerCase() !== identityName.toLowerCase()) return undefined;
    for (const channelName of OWNER_CHANNELS) {
      const first = ownerBindings(owner, channelName)[0];
      if (first) return { channelName, chatId: first };
    }
    return undefined;
  }

  /**
   * Never parses a raw key, so never a group. Not filtered by owner handle:
   * callers that must reach a current one check themselves.
   */
  dmReplyTarget(sessionKey: string): ReplyTarget | undefined {
    const identityName = dmIdentityFromSessionKey(sessionKey);
    if (identityName === undefined) return undefined;
    return this.getReplyTarget(sessionKey) ?? this.deriveReplyTargetFromConfig(identityName);
  }

  /** Includes groups: only for callers that address that session explicitly; private paths use dmReplyTarget. */
  sessionReplyTarget(sessionKey: string): ReplyTarget | undefined {
    if (isDmSessionKey(sessionKey)) return this.dmReplyTarget(sessionKey);
    return this.getReplyTarget(sessionKey) ?? replyTargetFromRawSessionKey(sessionKey);
  }

  /** At daemon start, so every later channel binds to one session. Writes nothing when already linked. */
  prepareOwnerSession(): string | undefined {
    const owner = this.ownerConfig;
    if (!owner) return undefined;
    const key = ownerSessionKey(owner);
    if (this.sessions.hasSessionLink(key)) return key;
    const routed = this.maybeMigrate(owner);
    if (routed !== key) return routed;
    try {
      this.sessions.ensureEntry(key);
    } catch (err) {
      log.warn({ err, key }, "Could not pre-create the owner session entry; it is created on the first message instead");
    }
    return key;
  }

  /**
   * Adopts a legacy channel session into `dm:` only while the owner key has
   * never had an entry, so it cannot fork or roll back (and `/new` never
   * re-runs it); with several candidates nothing is guessed. Best effort: if
   * the registry cannot be read, routes to the legacy key, which keeps the
   * conversation reachable without blocking adoption forever.
   */
  private maybeMigrate(owner: OwnerConfig): string {
    const sessionKey = ownerSessionKey(owner);
    if (this.sessions.hasSessionLink(sessionKey)) return sessionKey;
    if (this.sessions.hasEverHadEntry(sessionKey)) return sessionKey;

    // Matched against the live registry rather than rebuilt from the config
    // value: an iMessage binding is a handle ("+15551234567") while the
    // session it routed to is keyed by chat GUID ("imessage:any;-;+1555…").
    const activeKeys = this.sessions.listSdkSessionIds().map(([key]) => key);
    const candidates = new Set<string>();
    for (const channelName of OWNER_CHANNELS) {
      for (const bound of ownerBindings(owner, channelName)) {
        for (const key of legacySessionKeysForBinding(activeKeys, channelName, bound)) candidates.add(key);
      }
    }
    const list = [...candidates];
    const [only] = list;
    if (only === undefined) return sessionKey;

    if (list.length === 1) {
      try {
        this.adopt(only, sessionKey);
      } catch (err) {
        log.warn(
          { err, from: only, to: sessionKey },
          "Session adoption could not be persisted; routing to the existing channel-scoped session and retrying on the next message",
        );
        return only;
      }
      log.info({ from: only, to: sessionKey }, "Adopted the owner's earlier per-channel session");
      return sessionKey;
    }

    log.warn(
      { candidates: list, ownerKey: sessionKey },
      "Several earlier per-channel sessions belong to the owner; refusing to guess which to adopt. They stay on disk and searchable; the owner session starts fresh.",
    );
    return sessionKey;
  }
}
