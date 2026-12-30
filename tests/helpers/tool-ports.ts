import type { TomoToolPorts } from "../../src/mcp/caller-scope.js";
import type { PermissionBroker } from "../../src/permissions/broker.js";
import type { SubsessionService } from "../../src/agent/subsessions/service.js";
import type { CredentialBroker } from "../../src/credentials/broker.js";
import type { TakeoverService } from "../../src/browser-takeover/service.js";

/** What a test gives the tools: only the members it expects them to reach, each with its real signature. */
export interface FakeToolParts {
  access?: Partial<TomoToolPorts["access"]>;
  turns?: Partial<TomoToolPorts["turns"]>;
  send?: Partial<TomoToolPorts["send"]>;
  sessions?: Partial<TomoToolPorts["sessions"]>;
  compact?: Partial<TomoToolPorts["compact"]>;
  ownerFullPromptTurn?: TomoToolPorts["ownerFullPromptTurn"];
  memoryOriginFor?: TomoToolPorts["memoryOriginFor"];
  questions?: Partial<TomoToolPorts["questions"]>;
  subsessions?: Partial<SubsessionService>;
  permissionBroker?: Partial<PermissionBroker>;
  credentialBroker?: Partial<CredentialBroker>;
  takeover?: Partial<TakeoverService>;
}

/**
 * Tool ports for a test: a member it did not give is missing, so a tool that
 * reaches it fails the test. No sub-sessions and no credential broker unless
 * given (the tools those turn on are not listed).
 */
export function fakeToolPorts(parts: FakeToolParts = {}): TomoToolPorts {
  const notGiven = (name: string) => () => { throw new Error(`the test gave the tools no ${name}`); };
  return {
    access: parts.access ?? {},
    turns: parts.turns ?? {},
    send: parts.send ?? {},
    sessions: parts.sessions ?? {},
    compact: parts.compact ?? {},
    ownerFullPromptTurn: parts.ownerFullPromptTurn ?? notGiven("ownerFullPromptTurn"),
    memoryOriginFor: parts.memoryOriginFor ?? notGiven("memoryOriginFor"),
    questions: parts.questions ?? {},
    subsessions: parts.subsessions,
    permissionBroker: parts.permissionBroker ?? {},
    credentialBroker: parts.credentialBroker ?? null,
    takeover: parts.takeover,
  } as TomoToolPorts;
}
