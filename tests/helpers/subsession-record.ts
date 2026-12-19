import type { SubsessionRecord } from "../../src/agent/subsessions/types.js";

export function taskRecord(overrides: Partial<SubsessionRecord> = {}): SubsessionRecord {
  return {
    id: "s1", sessionKey: "task:s1", parentKey: "dm:owner", title: "Review", brief: "Read the diff.", status: "active",
    createdAt: 1, lastActivityAt: 1, activeMs: 0, resumeNeeded: false, startDelivered: true,
    interruptStreak: 0, failStreak: 0, turnsWithoutProgress: 0, restartRequested: false, reportDelivered: false,
    compactPending: false, postCompactReminder: false, pendingInput: [], nextInputSeq: 1, ownerMessageIds: [],
    conversation: [], conversationSeq: 0, mirrorSeenSeq: 0, seenThrough: 0, sent: [], transitions: [], ...overrides,
  };
}
