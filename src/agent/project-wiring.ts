import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { readHistoryPage } from "../sessions/history-reader.js";
import type { OwnerText } from "../i18n/index.js";
import { isSpaceSessionKey, spaceSessionKey } from "../sessions/keys.js";
import { ownerSaidLately, ownerSpokeAt } from "../sessions/owner-said.js";
import type { SessionStore } from "../sessions/store.js";
import type { SpaceStore } from "../spaces/store.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import { ProjectMessages, type ProjectMessagesDeps } from "./project-messages.js";
import { ProjectNotes, projectNoteStore, type ProjectNotesDeps } from "./project-notes.js";
import { ExchangeLimits, exchangeStore, type ExchangeLimitsDeps } from "./exchange-limits.js";
import { ProjectPeers, type ProjectPeersDeps } from "./project-peers.js";
import type { PushBell } from "./push-bell.js";
import type { SpaceFeed } from "./space-feed.js";
import type { SubsessionWakesDeps } from "./subsessions/wakes.js";
import { markOwnerAudience } from "../tomo-event.js";
import { TurnOrigins } from "./turn-origins.js";
import type { UsageLimitHook } from "./usage-limit-reset.js";

/** The web channel's side of a new project (channels/web.ts `makeSpace`). */
interface SpaceMaker { makeSpace?(title: string, icon: string | undefined, coordinator: boolean, instructions: string): { id: string; title: string } }

/** The owner's projects' keys; none when the spaces cannot be read. */
function projectKeysOf(spaces: Pick<SpaceStore, "list">): string[] {
  try { return spaces.list().filter((s) => s.coordinator === true).map((s) => spaceSessionKey(s.id)); } catch { return []; }
}

/**
 * What the wakes ask of the projects. `runRelayTurn`: a task's wake turn on
 * `key`, with the push about the task it passes on (`PushBell.during`);
 * `quiet` on a project, what the turn says is recorded on its page and rings
 * no phone (`SpaceFeed.quietly`). `projectKeys`: the projects to wake for at
 * start.
 */
export function wakePorts(
  spaceFeed: Pick<SpaceFeed, "quietly">, pushBell: Pick<PushBell, "during">, spaces: Pick<SpaceStore, "list">,
  runTaskRelay: (prompt: string, key: string, turnKind: OwnerText, onUsageLimit?: UsageLimitHook) => Promise<unknown>,
): Pick<SubsessionWakesDeps, "runRelayTurn"> & Required<Pick<SubsessionWakesDeps, "projectKeys">> {
  return {
    runRelayTurn: (prompt, key, turnKind, { waiting, onUsageLimit, quiet } = {}) => {
      const run = () => pushBell.during(key, waiting, () => runTaskRelay(prompt, key, turnKind, onUsageLimit).then(() => {}));
      return quiet && isSpaceSessionKey(key) ? spaceFeed.quietly(key, run) : run();
    },
    projectKeys: () => projectKeysOf(spaces),
  };
}

/**
 * The owner's main conversation making, writing to, listing and reading their
 * projects (agent/project-messages.ts), the projects writing to each other
 * (agent/project-peers.ts), and which project turns read a
 * message from it (agent/turn-origins.ts).
 */
export function createProjectParts(parts: {
  ownerKey: () => string | undefined;
  spaces: Pick<SpaceStore, "list">;
  sessions: Pick<SessionStore, "get">;
  pendingNotesQueue: Pick<PendingNotesQueue, "queueNote" | "queueNoteWith">;
  getChannel: (name: string) => Channel | undefined;
  spaceFeed: Pick<SpaceFeed, "fromMain" | "fromProject" | "tell">;
  wake: (key: string) => void;
  /** The wakes run only with background tasks on (SubsessionWakes). */
  canWake: () => boolean;
  heldBy: (key: string) => { open: number; needsOwner: number } | undefined;
}): { turnOrigins: TurnOrigins; projectMessages: ProjectMessages; projectNotes: ProjectNotes; projectPeers: ProjectPeers } {
  const { spaces, sessions, pendingNotesQueue, getChannel } = parts;
  const projectMessages = new ProjectMessages({
    spaces: () => spaces.list(),
    ownerSaid: (key) => ownerSaidLately(sessions.get(key).messages),
    record: (key, text) => parts.spaceFeed.fromMain(key, text),
    queueNote: (key, note) => pendingNotesQueue.queueNote(key, note),
    wake: parts.wake,
    heldBy: parts.heldBy,
    lastActivity: (key) => sessions.get(key).messages.at(-1)?.timestamp,
    // A project is made the way the page makes one, so every open page lists it at once; no web UI, no project.
    create: (title, icon, instructions) => (getChannel("web") as (Channel & SpaceMaker) | undefined)?.makeSpace?.(title, icon, true, instructions),
    history: async (key) => (await readHistoryPage({ sessionsDir: config.sessionsDir, sdkSessionsDir: config.sdkSessionsDir }, key)).messages,
  } satisfies AllDeps<ProjectMessagesDeps>);
  // A project's notes for the main conversation and for other projects are counted together.
  const noteStore = projectNoteStore(config.dbPath);
  const projectNotes = new ProjectNotes({
    spaces: () => spaces.list(),
    ownerKey: parts.ownerKey,
    store: noteStore,
    queueNote: (key, note, also) => pendingNotesQueue.queueNoteWith(key, note, also),
    // A project's words are the owner's business alone: no turn a group has a part in reads them.
    queueForMain: (key, note, also) => pendingNotesQueue.queueNoteWith(key, markOwnerAudience(note), also),
    canWake: parts.canWake,
    wake: parts.wake,
    record: (key, text) => parts.spaceFeed.fromMain(key, text),
    now: Date.now,
  } satisfies AllDeps<ProjectNotesDeps>);
  const limits = new ExchangeLimits({
    store: exchangeStore(config.dbPath),
    ownerSpokeAt: (key) => ownerSpokeAt(sessions.get(key).messages),
    canWake: parts.canWake,
    tellOwner: (key, text) => parts.spaceFeed.tell(key, text),
    now: Date.now,
  } satisfies AllDeps<ExchangeLimitsDeps>);
  const projectPeers = new ProjectPeers({
    spaces: () => spaces.list(),
    notes: noteStore,
    limits,
    queueNote: (key, note, also) => pendingNotesQueue.queueNoteWith(key, note, also),
    wake: parts.wake,
    record: (key, text, from) => parts.spaceFeed.fromProject(key, text, from),
    now: Date.now,
  } satisfies AllDeps<ProjectPeersDeps>);
  return { turnOrigins: new TurnOrigins(parts.ownerKey), projectMessages, projectNotes, projectPeers };
}
