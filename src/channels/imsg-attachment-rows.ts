// What an imsg attachment row is before its bytes are read: a link preview
// to skip, or a file that may not have fully landed yet.

/**
 * chat.db's synthetic link-preview rows: every URL sent gets a companion
 * `attachment` row with a rich-link plist, which must not become a notice.
 * A missing MIME is no test (`.jsonl` and the like have none). Both the
 * `.pluginPayloadAttachment` name and its dynamic UTI (a stable encoding, not
 * per machine) are checked, since either alone is one rename from failing
 * open. Missing this is the safe direction: a stray notice line, not a lost file.
 */
const PLUGIN_PAYLOAD_SUFFIX = ".pluginpayloadattachment";
const PLUGIN_PAYLOAD_UTI = "dyn.age81a5dzq7y066dbtf0g82peqf4hk2pdrb00n5xy";

export function isPluginPayloadAttachment(att: Record<string, unknown>): boolean {
  const uti = typeof att.uti === "string" ? att.uti.toLowerCase() : "";
  if (uti === PLUGIN_PAYLOAD_UTI) return true;
  for (const key of ["transfer_name", "filename", "original_path", "path"] as const) {
    const value = att[key];
    if (typeof value === "string" && value.toLowerCase().endsWith(PLUGIN_PAYLOAD_SUFFIX)) return true;
  }
  return false;
}

/** An attachment found on disk: which of its paths, its size, and whether the file is empty. */
export type OnDiskAttachment = { att: Record<string, unknown>; path: string; size: number; empty: boolean };

/**
 * Messages can put a small preview at the final path before the full file
 * lands, so a file short of imsg's declared size is deferred to the watch
 * (whose own test is transfer_state, else a size held across polls). A
 * converted file or one with no declared size is exempt.
 */
export function shortOfDeclaredSize(onDisk: { att: Record<string, unknown>; path: string; size: number }): boolean {
  if (typeof onDisk.att.converted_path === "string" && onDisk.path === onDisk.att.converted_path) return false;
  const declared = onDisk.att.total_bytes ?? onDisk.att.byte_size;
  return typeof declared === "number" && declared > 0 && onDisk.size < declared;
}
