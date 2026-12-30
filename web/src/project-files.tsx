import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Folder } from "lucide-react";
import type { WebProjectFiles, WebSession, WebShelfItem } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { useTranslation } from "./i18n/index.js";
import { Lightbox, useFileOpener } from "./message-body.js";
import { SHELF_ICONS, SHELF_IMAGE_TYPES } from "./shelf/shared.js";
import { useResource } from "./study-data.js";
import { formatSize } from "./uploads.js";
import { isVideoName } from "./video-player.js";

/** Past this, the panel says how much the folder holds: nothing is removed for the owner, and nothing is refused. */
export const PROJECT_FILES_LARGE_BYTES = 1024 ** 3;

const pathOf = (item: WebShelfItem) => (item.folder === undefined ? item.name : `${item.folder}/${item.name}`);

/**
 * A project's folder of files, to look at: its top level and one level of
 * folders, each file opened as a Shelf file is (a preview where there is one,
 * else a download). Nothing here changes the folder.
 */
export function ProjectFiles({ space, onDone }: { space: WebSession; onDone: () => void }) {
  const { t } = useTranslation();
  const [files] = useResource<WebProjectFiles>(`/spaces/${space.id}/files`);
  const base = `/api/v1/spaces/${space.id}/files`;
  const listing = files.state === "ready" ? files.value : undefined;
  const empty = listing !== undefined && listing.items.length === 0 && listing.folders.every((f) => f.items.length === 0);
  return <div className="flex flex-col gap-2.5" data-testid="project-files">
    <p className="m-0 font-medium">{t("spaces.filesLabel", { title: space.title })}</p>
    {files.state === "loading" && <p className="m-0 text-meta text-muted-foreground">{t("spaces.filesLoading")}</p>}
    {files.state === "error" && <p role="alert" className="m-0 text-meta text-destructive">{t("spaces.filesFailed")}</p>}
    {empty && <p className="m-0 text-meta leading-relaxed text-muted-foreground">{t("spaces.filesEmpty")}</p>}
    {listing && !empty && <div className="-mx-1 flex max-h-[50vh] flex-col gap-0.5 overflow-y-auto">
      {listing.items.map((item) => <FileRow key={pathOf(item)} item={item} base={base} />)}
      {listing.folders.filter((f) => f.items.length > 0).map((folder) => <section key={folder.name} aria-label={folder.name} className="flex flex-col gap-0.5">
        <h3 className="m-0 flex items-center gap-1.5 px-2 pt-2 pb-0.5 text-meta font-medium text-muted-foreground"><Folder className="size-3.5" strokeWidth={1.75} aria-hidden="true" />{folder.name}</h3>
        {folder.items.map((item) => <FileRow key={pathOf(item)} item={item} base={base} />)}
      </section>)}
    </div>}
    {listing?.truncated && <p className="m-0 text-meta text-muted-foreground">{t("spaces.filesMore")}</p>}
    {listing && <p className="m-0 text-meta leading-relaxed text-muted-foreground">
      {t("spaces.filesWhere", { path: `${listing.path}/`, size: formatSize(listing.bytes) })}
      {listing.bytes >= PROJECT_FILES_LARGE_BYTES && <> {t("spaces.filesLarge")}</>}</p>}
    <div className="flex justify-end">
      <Button type="button" variant="ghost" size="sm" className="text-meta" onClick={onDone}>{t("spaces.close")}</Button>
    </div>
  </div>;
}

function FileRow({ item, base }: { item: WebShelfItem; base: string }) {
  const { t } = useTranslation("chat");
  const query = `?name=${encodeURIComponent(pathOf(item))}`;
  const url = `${base}/file${query}`;
  const file = useFileOpener(item.name, url, undefined, `${base}/pdf${query}`, isVideoName(item.name) ? `${base}/video${query}` : undefined, url);
  const [picture, setPicture] = useState<string>();
  const shown = useRef<string | undefined>(undefined);
  shown.current = picture;
  const opening = useRef(0);
  useEffect(() => () => { opening.current++; if (shown.current) URL.revokeObjectURL(shown.current); }, []);
  const closePicture = () => { opening.current++; if (picture) URL.revokeObjectURL(picture); setPicture(undefined); };
  const open = async () => {
    if (item.kind !== "image") { void file.open(); return; }
    const mine = ++opening.current;
    try {
      const blob = await file.read();
      if (opening.current !== mine) return;
      const ext = /\.([a-z0-9]+)$/i.exec(item.name)?.[1]?.toLowerCase() ?? "";
      setPicture(URL.createObjectURL(new Blob([blob], { type: SHELF_IMAGE_TYPES[ext] ?? "application/octet-stream" })));
      file.setFailed(false);
    } catch { if (opening.current === mine) file.setFailed(true); }
  };
  const Icon = SHELF_ICONS[item.kind];
  const opens = item.kind === "image" || file.kind !== undefined;
  return <div role="group" aria-label={t("file.labelSize", { name: item.name, size: formatSize(item.size) })} data-project-file={pathOf(item)} className="flex min-w-0 items-center gap-1">
    <button type="button" onClick={() => void open()} aria-label={opens ? t("file.preview", { name: item.name }) : t("file.download", { name: item.name })} title={item.name}
      data-press="row" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-[background-color,scale] hover:bg-hover">
      <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-ui">{item.name}</span>
      {file.failed ? <span role="status" className="shrink-0 text-meta text-destructive">{t("file.failed")}</span>
        : <span className="shrink-0 text-meta text-muted-foreground tabular-nums">{formatSize(item.size)}</span>}
    </button>
    <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={t("file.download", { name: item.name })} title={t("file.download", { name: item.name })}
      className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground"><Download className="size-4" strokeWidth={1.75} /></button>
    {/* On <body>: the panel is a popover, whose own box would hold a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </div>;
}
