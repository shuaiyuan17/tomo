import type { HistoryMessage } from "../../src/web/protocol.js";

/** Who left a message on this page from another conversation (letter.tsx draws it). */

/** A project as a message names it: `title` is what it was called there, for when it is no longer listed. */
export interface ProjectRef { title: string; sessionId: string }
type Marks = Pick<HistoryMessage, "fromMain"> & { fromProject?: ProjectRef };

/** The project that left it, when one did. */
export const projectLeft = (message: Marks): ProjectRef | undefined => message.fromProject;
/** The main conversation or another project left it: it is no message of this conversation's. */
export const isLeft = (message: Marks): boolean => message.fromMain === true || !!message.fromProject;
