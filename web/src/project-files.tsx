import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Folder, FolderOpen } from "lucide-react";
import type { WebSession, WebShelfItem } from "../../src/web/protocol.js";
import type { WebProjectFiles } from "../../src/web/project-files.js";
import { cn } from "@/lib/utils";
import { useTranslation } from "./i18n/index.js";
import { Lightbox, useFileOpener } from "./message-body.js";
import { SHELF_ICONS, SHELF_IMAGE_TYPES } from "./shelf/shared.js";
import { useResource, type Resource } from "./study-data.js";
import { Empty, gutter, meta, SectionHeading, Status } from "./study-ui.js";
import { formatSize } from "./uploads.js";
import { isVideoName } from "./video-player.js";

/** Past this, the page says the folder holds a lot: nothing is removed for the owner, and nothing is refused. */
export const PROJECT_FILES_LARGE_BYTES = 1024 ** 3;

const pathOf = (item: WebShelfItem) => (item.folder === undefined ? item.name : `${item.folder}/${item.name}`);

const NO_PROJECTS: readonly WebSession[] = [];
const READING: Resource<unknown> = { state: "loading" };
const READ: Resource<unknown> = { state: "ready", value: null };

/** What a project's part of the page came to: `shown` is a list, or the line that says its folder could not be read. */
type Part = "loading" | "empty" | "shown";

/**
 * The Study's Project files page: each project that has files, under its name,
 * every file opened as a Shelf file is (a preview where there is one, else a
 * download). Nothing here changes a folder. A project with no file is left out.
 */
export function ProjectFilesPage({ projects = NO_PROJECTS, reload }: { projects?: readonly WebSession[]; reload: number }) {
  const { t } = useTranslation("study");
  const [parts, setParts] = useState<Record<string, Part>>({});
  const report = useCallback((id: string, part: Part) => setParts((old) => (old[id] === part ? old : { ...old, [id]: part })), []);
  const known = projects.map((project) => parts[project.id] ?? "loading");
  const waiting = known.includes("loading");
  return <div data-testid="project-files">
    <Status resource={waiting ? READING : READ}>{known.every((part) => part === "empty") && <Empty icon={<FolderOpen strokeWidth={1.75} />}>{t("projectFiles.empty")}</Empty>}</Status>
    {/* Together, once every folder is read: no project's list pushes another's down as it lands. */}
    <div hidden={waiting}>{projects.map((project) => <ProjectPart key={project.id} project={project} reload={reload} onPart={report} />)}</div>
  </div>;
}

function ProjectPart({ project, reload, onPart }: { project: WebSession; reload: number; onPart: (id: string, part: Part) => void }) {
  const { t } = useTranslation("study");
  const heading = useId();
  const [files] = useResource<WebProjectFiles>(`/spaces/${project.id}/files`, reload);
  const base = `/api/v1/spaces/${project.id}/files`;
  const listing = files.state === "ready" ? files.value : undefined;
  const folders = listing?.folders.filter((folder) => folder.items.length > 0) ?? [];
  // A project deleted since the page was drawn has nothing to list, as one with an empty folder.
  const part: Part = files.state === "loading" ? "loading"
    : files.state === "error" ? (files.code === "project_files_not_found" ? "empty" : "shown")
      : files.value.items.length + folders.length > 0 ? "shown" : "empty";
  useEffect(() => { onPart(project.id, part); }, [onPart, project.id, part]);
  if (part !== "shown") return null;
  return <section className="mb-[22px]" aria-labelledby={heading} data-project-files={project.id}>
    <SectionHeading id={heading} note={listing && <span className="min-w-0 truncate"><span className="font-mono">{listing.path}/</span> · {formatSize(listing.bytes)}</span>}>{project.title}</SectionHeading>
    {!listing && <p role="alert" className={cn(gutter, "m-0 py-1.5 text-ui text-destructive")}>{t("projectFiles.failed")}</p>}
    {listing?.items.map((item) => <FileRow key={pathOf(item)} item={item} base={base} />)}
    {folders.map((folder) => <section key={folder.name} aria-label={folder.name}>
      <h3 className={cn(meta, gutter, "m-0 flex items-center gap-1.5 pt-2 pb-0.5 font-medium")}><Folder className="size-3.5" strokeWidth={1.75} aria-hidden="true" />{folder.name}</h3>
      {folder.items.map((item) => <FileRow key={pathOf(item)} item={item} base={base} />)}
    </section>)}
    {listing?.truncated && <p className={cn(meta, gutter, "mt-1 mb-0")}>{t("projectFiles.more")}</p>}
    {listing && listing.bytes >= PROJECT_FILES_LARGE_BYTES && <p className={cn(meta, gutter, "mt-1 mb-0")}>{t("projectFiles.large")}</p>}
  </section>;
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
      data-press="row" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-3 py-2 text-left transition-[background-color,scale] hover:bg-hover">
      <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-ui">{item.name}</span>
      {file.failed ? <span role="status" className="shrink-0 text-meta text-destructive">{t("file.failed")}</span>
        : <span className="shrink-0 text-meta text-muted-foreground tabular-nums">{formatSize(item.size)}</span>}
    </button>
    <button type="button" data-press="icon" onClick={() => void file.download()} aria-label={t("file.download", { name: item.name })} title={t("file.download", { name: item.name })}
      className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground"><Download className="size-4" strokeWidth={1.75} /></button>
    {/* On <body>: the Study's panel is a container, whose own box would hold a fixed overlay inside it. */}
    {createPortal(<>{file.overlay}
      {item.kind === "image" && <Lightbox src={picture} pictures={picture ? [picture] : []} onShow={() => {}} onClose={closePicture} />}</>, document.body)}
  </div>;
}
