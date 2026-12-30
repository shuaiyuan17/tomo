import type { WebCatalog, WebSession } from "../protocol.js";
import type { WebAttachmentKinds } from "../space-protocol.js";
import type { WebServer } from "./route.js";

type UploadKinds = WebServer["uploadKinds"];

/** A space that is no project has no tool to open a file with: it takes only what the model sees in the message itself. */
export function kindsFor(session: Pick<WebSession, "kind" | "project">, kinds: UploadKinds): UploadKinds {
  return session.kind === "space" && !session.project ? { images: kinds.images, files: false } : kinds;
}

function attachmentsOf(session: WebSession, kinds: UploadKinds): WebAttachmentKinds {
  if (!session.writable) return "none";
  const { images, files } = kindsFor(session, kinds);
  return files ? "all" : images ? "images" : "none";
}

/** The catalog as the page and the apps get it: each conversation with what a message there may carry. */
export function listedCatalog({ deps, uploadKinds }: Pick<WebServer, "deps" | "uploadKinds">): WebCatalog {
  const { sessions, ownerId, setupRequired, spacesUnreadable } = deps.data.catalog();
  const kinds = deps.uploadsDir ? uploadKinds : { images: false, files: false };
  return { sessions: sessions.map((session) => ({ ...session, attachments: attachmentsOf(session, kinds) })), ownerId, setupRequired,
    ...(spacesUnreadable ? { spacesUnreadable } : {}) };
}
