import { z } from "zod";
import { isSpaceIcon } from "../spaces/limits.js";

/** A project as another conversation's page names it: its title, and its WebSession.id. */
export interface WebProjectRef { title: string; sessionId: string }
/**
 * What one conversation writes to another, never to a person or a group, as its call asked for it: whether it went is the result's to say.
 * `project_message`: to a project's coordinator, whichever tool wrote it. `targetId`: the project's WebSession.id, never its key; `target`: its title as the call named it.
 * `main_notify`: a project's, to the owner's main conversation. `chars`: the whole length.
 */
export type WebLetterActivity =
  | { kind: "project_message"; targetId?: string; target?: string; text: string; textTruncated?: true; chars: number }
  | { kind: "main_notify"; text: string; textTruncated?: true; chars: number };
/**
 * What a message in one conversation may carry (`WebSession.attachments`).
 * `none`: nothing. `images`: pictures the server knows by their bytes, `capabilities.maxImageBytes` at most, in a
 * message's `images`; one with anything else in it is refused whole. `all`: pictures and any other file.
 */
export type WebAttachmentKinds = "none" | "images" | "all";

const browserSessionId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** `POST /stop`: the owner's turn, or the space's this names. Not strict: older clients may send other fields. */
export const stopSchema = z.object({ sessionId: browserSessionId.optional() });
/** A space's title as the page sends it; the store trims and checks it again. */
const spaceTitleSchema = z.string().min(1).max(200);
/** The store's own byte limit is checked by the daemon; this only bounds the request. */
const spaceInstructionsSchema = z.string().max(64 * 1024);
/** A line icon's name or one emoji (isSpaceIcon); null on an update puts the default icon back. */
const spaceIconSchema = z.string().refine(isSpaceIcon);
/** `coordinator`: make it a project. Asked only here: the update schema has no such field, and never gets one (spaces/store.ts). */
export const spaceCreateSchema = z.object({ title: spaceTitleSchema, icon: spaceIconSchema.optional(), coordinator: z.boolean().optional() }).strict();
export const spaceUpdateSchema = z.object({ title: spaceTitleSchema.optional(), icon: spaceIconSchema.nullable().optional() }).strict()
  .refine((input) => input.title !== undefined || input.icon !== undefined, { message: "nothing to change" });
/** `rev` always: an empty space's is the revision of "". */
export const spaceInstructionsSaveSchema = z.object({ text: spaceInstructionsSchema, rev: z.string().regex(/^[a-f0-9]{16}$/) }).strict();
/** A space's instructions and their revision (a save names the one it edited). */
export interface WebSpaceInstructions { text: string; rev: string }
/** A delete names itself: the page asked first (a confirm dialog). */
export const spaceDeleteSchema = z.object({ confirm: z.literal(true) }).strict();
export interface WebSpaceCreated { id: string }

/** The daemon RPCs (`rpcSchema`) that can name a space: stop its turn, make, rename, re-icon or delete one, read or save its instructions. */
export const SPACE_RPCS = [
  /** The owner conversation's running turn, or the space's `sessionId` names. */
  z.object({ method: z.literal("stop"), epoch: z.uuid(), sessionId: browserSessionId.optional() }).strict(),
  z.object({ method: z.literal("space-create"), epoch: z.uuid(), input: spaceCreateSchema }).strict(),
  z.object({ method: z.literal("space-update"), epoch: z.uuid(), sessionId: browserSessionId, input: spaceUpdateSchema }).strict(),
  z.object({ method: z.literal("space-delete"), epoch: z.uuid(), sessionId: browserSessionId }).strict(),
  z.object({ method: z.literal("space-instructions"), sessionId: browserSessionId }).strict(),
  z.object({ method: z.literal("space-instructions-save"), epoch: z.uuid(), sessionId: browserSessionId, input: spaceInstructionsSaveSchema }).strict(),
] as const;
