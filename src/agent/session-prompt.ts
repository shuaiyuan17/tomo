/**
 * The system prompt of one session, as blocks, for whichever runtime serves
 * it: the static prompt (the workspace prompt, or a sub-session's own), the
 * cache boundary, then the `# SESSION` and `# RUNTIME` sections. No SDK
 * import; the Claude path (`sdkOptions`) wraps the blocks in its own option.
 */

import { config } from "../config.js";
import { buildSystemPrompt } from "../workspace/index.js";
import type { PromptContextLines } from "../workspace/prompt-context-diff.js";
import { assembleSystemPrompt, renderRuntimeSection, renderSessionSection, type SessionPromptContext } from "../workspace/system-prompt-blocks.js";
import { isGroupSessionKey, isSpaceSessionKey } from "../sessions/keys.js";
import { buildSpacePrompt } from "../spaces/prompt.js";
import { modelLabel } from "../models.js";
import { resolveGroupPolicy, type MemoryView } from "../permissions/group-policy.js";
import { seesAllMemory } from "../workspace/memory-index.js";

/** What of a session the prompt is built from (`SessionContext` has all of it). */
export interface SessionPromptInput extends SessionPromptContext {
  /** See SessionContext.onPromptContext. */
  onPromptContext?: (context: PromptContextLines) => void;
  /** See SessionContext.sharedPrompt. */
  sharedPrompt?: boolean;
  /** See SessionContext.subsession. */
  subsession?: { staticPrompt: string; groupScope: boolean };
  /** See SessionContext.space. */
  space?: { staticPrompt: string; project?: true };
}

export interface SessionPrompt {
  /** `[static, BOUNDARY, ...dynamic]` for the resolved `model` (a separate step: `sdkOptions` resolves the model later). */
  blocksFor(model: string): string[];
  /** The session's audience is a group: its own key, or a sub-session's owning scope. */
  isGroup: boolean;
  /** The blocks are a dm: session's SHARED variant (never a group's or a sub-session's). */
  readonly sharedVariant: boolean;
}

/** Is a group's own session built with the owner's prompt, private memory loaded? Fixed when it is built. */
export function promptIsOwners(groupKey: string | undefined): boolean {
  return groupKey !== undefined && resolveGroupPolicy(groupKey, config).own.privateMemory === "open";
}

/** The shared memory a group's own session sees (its `memory` policy); undefined for any other key. Fixed when the session is built: a change resumes it (`SessionAccess.groupSessionLimits`). */
export function groupMemoryView(sessionKey: string | undefined): MemoryView | undefined {
  return sessionKey !== undefined && isGroupSessionKey(sessionKey) ? resolveGroupPolicy(sessionKey, config).own.memory : undefined;
}

/** Is the session's audience a group? */
export function isGroupSession(sessionContext: SessionPromptInput | undefined): boolean {
  const subsession = sessionContext?.subsession;
  // Privacy follows the scope that spawned a sub-session, never the task key.
  return subsession ? subsession.groupScope : sessionContext ? isGroupSessionKey(sessionContext.sessionKey) : false;
}

/** Build a session's prompt: the static part once (its lines go to `onPromptContext`); `blocksFor` adds the model's name. */
export function buildSessionPrompt(sessionContext: SessionPromptInput | undefined): SessionPrompt {
  const subsession = sessionContext?.subsession;
  const isGroup = isGroupSession(sessionContext);
  const space = sessionContext !== undefined && isSpaceSessionKey(sessionContext.sessionKey);
  const staticPrompt = space
    ? sessionContext.space?.staticPrompt ?? buildSpacePrompt("")
    : subsession
    ? subsession.staticPrompt
    // A `groupFullAccess` group's own session gets the owner's prompt, private
    // memory included (permissions/group-policy.ts); its group block (title,
    // participants) is still added below.
    : buildSystemPrompt({ isGroup: isGroup && !promptIsOwners(sessionContext?.sessionKey), shared: !isGroup && sessionContext?.sharedPrompt === true, subsessions: config.subsessions.enabled,
      ...(isGroup && !seesAllMemory(groupMemoryView(sessionContext?.sessionKey)) ? { memoryView: groupMemoryView(sessionContext?.sessionKey) } : {}), onContext: sessionContext?.onPromptContext });

  // Runtime context that cannot live in the user-editable workspace prompt.
  // It goes after the cache boundary (workspace/system-prompt-blocks.ts): it
  // names this one session, so before the marker it would stop every other
  // session sharing the prefix.
  const dynamicSections: string[] = [];
  if (sessionContext) dynamicSections.push(renderSessionSection(sessionContext));

  return {
    blocksFor(model) {
      // A model cannot reliably introspect its own identity, so the prompt
      // states it. Built once per live session: a /model switch closes the
      // session and the resume carries the new line. It names the model Tomo
      // asked for; a gateway routing to another model is not seen here.
      const resolvedModel = model;
      const resolvedLabel = modelLabel(resolvedModel);
      const modelDisplay = resolvedLabel === resolvedModel ? resolvedModel : `${resolvedModel} — ${resolvedLabel}`;
      return assembleSystemPrompt(staticPrompt, [...dynamicSections, renderRuntimeSection(modelDisplay)]);
    },
    isGroup,
    // Decided when read (after `sdkOptions` resolves the model), not when the
    // static prompt is built.
    get sharedVariant() {
      return !isGroup && !space && !sessionContext?.subsession && sessionContext?.sharedPrompt === true;
    },
  };
}
