/** The Shelf: what the agent made for the owner, one file each. */
export const shelf = {
  label: "Shelf",
  count_one: "{{count}} thing", count_other: "{{count}} things",
  refresh: "Refresh",
  empty: "Nothing here yet. Ask {{agent}} for a report, a slide deck or a small tool, and it lands on the shelf.",
  error: { unreadable: "The shelf folder can't be read. Check ~/.tomo/workspace/shelf on the Mac.", other: "The shelf couldn't be loaded. Try again in a moment." },
  missing: "“{{name}}” isn't on the shelf any more.",
  kind: { page: "Page", markdown: "Note", text: "Text", pdf: "PDF", image: "Picture", slides: "Slides", document: "Document", spreadsheet: "Spreadsheet", file: "File" },
  meta: "{{kind}} · {{time}}",
  open: "Open {{title}}",
  download: "Download {{name}}",
  failed: "Couldn't open it. Try again.",
  back: "Back to the shelf",
  sandboxed: "Updated {{time}} · runs sandboxed, offline",
} as const;
