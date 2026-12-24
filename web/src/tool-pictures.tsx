import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { ToolPicture } from "../../src/web/tool-images.js";
import { cn } from "@/lib/utils";
import { useActivityEnv } from "./activity-env.js";
import { Lightbox, Thumbnail } from "./message-body.js";
import { thumbSize } from "./sent-pictures.js";

/** A picture under a step is at most this tall and wide. */
const TALL_PX = 72, WIDE_PX = 200;

type View = (src: string, pictures: readonly string[]) => void;
const Viewer = createContext<View>(() => { /* Nothing to show it in. */ });

/**
 * The one viewer of the steps' pictures, over the conversation rather than in
 * a step: while a turn runs, its calls gather into groups and runs, and a
 * viewer inside one would close under whoever is looking.
 */
export function ToolPictureViewer({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<{ src?: string; pictures: readonly string[] }>({ pictures: [] });
  const view = useMemo<View>(() => (src, pictures) => setOpen({ src, pictures }), []);
  return <Viewer value={view}>
    {children}
    <Lightbox src={open.src} pictures={open.pictures} onShow={(src) => setOpen((old) => ({ ...old, src }))} onClose={() => setOpen(({ pictures }) => ({ pictures }))} />
  </Viewer>;
}

/** What a call (or a run of them) returned, small, under its line: its size is known before it is fetched, so nothing moves when it comes. `gallery`: tool-calls.tsx. */
export function ToolPictures({ pictures, gallery, className }: { pictures: readonly ToolPicture[]; gallery?: string; className?: string }) {
  const { sessionId } = useActivityEnv();
  const view = useContext(Viewer);
  if (!sessionId) return null;
  const url = (id: string) => `/api/v1/sessions/${sessionId}/tool-images/${id}`;
  return <div data-slot="tool-pictures" className={cn("mt-0.5 mb-1.5 flex flex-wrap items-start gap-1.5", className)}>
    {pictures.map(({ id, width, height }) => <Thumbnail key={id} src={url(id)} sticker={false} sent={thumbSize(width, height, WIDE_PX, TALL_PX)}
      className="grid min-h-6 min-w-6 place-items-center rounded-[6px]" onOpen={() => view(url(id), (gallery ? gallery.split(" ") : pictures.map((own) => own.id)).map(url))} />)}
  </div>;
}
