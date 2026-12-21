import { z } from "zod";

const browserSessionId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** `POST /stop`: the owner's turn, or the space's this names. Not strict: older clients may send other fields. */
export const stopSchema = z.object({ sessionId: browserSessionId.optional() });
/** A space's title as the page sends it; the store trims and checks it again. */
const spaceTitleSchema = z.string().min(1).max(200);
/** The store's own byte limit is checked by the daemon; this only bounds the request. */
const spaceInstructionsSchema = z.string().max(64 * 1024);
export const spaceCreateSchema = z.object({ title: spaceTitleSchema }).strict();
export const spaceUpdateSchema = z.object({ title: spaceTitleSchema.optional(), pinned: z.boolean().optional() }).strict()
  .refine((input) => input.title !== undefined || input.pinned !== undefined, { message: "nothing to change" });
/** `rev` always: an empty space's is the revision of "". */
export const spaceInstructionsSaveSchema = z.object({ text: spaceInstructionsSchema, rev: z.string().regex(/^[a-f0-9]{16}$/) }).strict();
/** A space's instructions and their revision (a save names the one it edited). */
export interface WebSpaceInstructions { text: string; rev: string }
export interface WebSpaceCreated { id: string }

/** The daemon RPCs (`rpcSchema`) that can name a space: stop its turn, make one, rename or pin one, read or save its instructions. */
export const SPACE_RPCS = [
  /** The owner conversation's running turn, or the space's `sessionId` names. */
  z.object({ method: z.literal("stop"), epoch: z.uuid(), sessionId: browserSessionId.optional() }).strict(),
  z.object({ method: z.literal("space-create"), epoch: z.uuid(), input: spaceCreateSchema }).strict(),
  z.object({ method: z.literal("space-update"), epoch: z.uuid(), sessionId: browserSessionId, input: spaceUpdateSchema }).strict(),
  z.object({ method: z.literal("space-instructions"), sessionId: browserSessionId }).strict(),
  z.object({ method: z.literal("space-instructions-save"), epoch: z.uuid(), sessionId: browserSessionId, input: spaceInstructionsSaveSchema }).strict(),
] as const;
