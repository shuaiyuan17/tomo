import { formatNumber, ownerT, type OwnerText } from "../i18n/index.js";
import type { LastingCause } from "./owner-instructions.js";

// Apart from owner-instructions.ts, which the web UI's build reaches through
// the group path policy: the server's catalogs stay out of the browser's types.

/** What the owner is told when groups lose their shell and file tools for `cause`: which limit, and what brings them back. */
export function groupToolsNotice(cause: LastingCause, workspaceDir: string): OwnerText {
  const t = ownerT("notices");
  switch (cause.kind) {
    case "folders": return t("groupTools.tooManyFolders", { workspace: workspaceDir, limit: formatNumber(cause.limit) });
    case "imports": return t("groupTools.tooManyImports", { limit: formatNumber(cause.limit) });
    case "unreadable": return t("groupTools.unreadable", { workspace: workspaceDir, code: cause.code });
  }
}
