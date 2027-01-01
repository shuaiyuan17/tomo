import type { HistoryMessage } from "../../src/web/protocol.js";
import type { WebProjectRef } from "../../src/web/space-protocol.js";

/** Who left a message on this page from another conversation (a row of left-behind.tsx). */

type Marks = Pick<HistoryMessage, "fromMain" | "fromProject">;

/** The project that left it, when one did. */
export const projectLeft = (message: Marks): WebProjectRef | undefined => message.fromProject;
/** The main conversation or another project left it: it is no message of this conversation's. */
export const isLeft = (message: Marks): boolean => message.fromMain === true || !!message.fromProject;
