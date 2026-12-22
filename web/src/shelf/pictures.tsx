import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useIsPresent } from "motion/react";
import { useTranslation } from "react-i18next";
import type { WebShelfItem } from "../../../src/web/protocol.js";
import { Lightbox } from "../message-body.js";
import { shelfHash, shelfPath } from "./route.js";
import { SHELF_IMAGE_TYPES, shelfFileUrl } from "./shared.js";

/**
 * Pictures on the Shelf page through like the system's photo viewer: the
 * viewer opened on one goes on to the others beside it (the same folder, or
 * the top), newest first. Each is read (as the file routes serve it) when it
 * is shown or next to the one shown, and let go when the viewer closes.
 */

/** The pictures beside one in `folder` (undefined: the top), newest first. */
export const ShelfPicturesContext = createContext<(folder: string | undefined) => readonly WebShelfItem[]>(() => []);

/** A picture's bytes as a `blob:` address, typed by its extension. */
async function readShelfPicture(path: string): Promise<string> {
  const response = await fetch(shelfFileUrl(path), { credentials: "same-origin", headers: { "x-tomo-request": "1" } });
  if (!response.ok) throw new Error(`shelf file ${response.status}`);
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return URL.createObjectURL(new Blob([await response.blob()], { type: SHELF_IMAGE_TYPES[ext] ?? "application/octet-stream" }));
}

/**
 * The viewer's pictures for `item`, opened as `own` (its `blob:` address;
 * undefined: closed). `src` and `pictures` are shelf paths; `resolve` gives
 * the one read so far (undefined: still reading). Paging puts the shown
 * picture's address in the bar (replaced, not pushed: closing still goes
 * back to the list in one step).
 */
export function useShelfPictures(item: WebShelfItem, own: string | undefined) {
  const siblings = useContext(ShelfPicturesContext)(item.folder);
  const ownKey = shelfPath(item);
  const keys = useMemo(() => {
    const all = siblings.map(shelfPath);
    return all.includes(ownKey) ? all : [ownKey];
  }, [siblings, ownKey]);
  const [current, setCurrent] = useState(ownKey);
  const [read, setRead] = useState<ReadonlyMap<string, string>>(() => new Map());
  const reading = useRef(new Set<string>());
  const held = useRef(read);
  held.current = read;
  // Closed: back to its own, and every other picture read is let go.
  useEffect(() => {
    if (own) return;
    setCurrent(ownKey);
    reading.current.clear();
    setRead((map) => { for (const url of map.values()) URL.revokeObjectURL(url); return map.size ? new Map() : map; });
  }, [own, ownKey]);
  useEffect(() => () => { for (const url of held.current.values()) URL.revokeObjectURL(url); }, []);
  // The shown picture and its neighbours, read once each.
  useEffect(() => {
    if (!own) return;
    const at = keys.indexOf(current);
    for (const key of [keys[at], keys[at + 1], keys[at - 1]]) {
      if (!key || key === ownKey || reading.current.has(key)) continue;
      reading.current.add(key);
      readShelfPicture(key).then((url) => {
        if (!reading.current.has(key)) { URL.revokeObjectURL(url); return; }
        setRead((map) => new Map(map).set(key, url));
      }, () => { /* left as the placeholder */ });
    }
  }, [own, current, keys, ownKey]);
  const show = (key: string) => {
    setCurrent(key);
    const shown = siblings.find((entry) => shelfPath(entry) === key);
    if (shown) history.replaceState(history.state, "", `${window.location.pathname}${window.location.search}${shelfHash(shown.name, shown.folder ?? null)}`);
  };
  return { src: own ? current : undefined, pictures: own ? keys : [], resolve: (key: string) => key === ownKey ? own : read.get(key), show };
}

/**
 * A picture in the wide pane (`src`: its `blob:` address), opening the
 * viewer when clicked. Paged to another, the pane follows it when the viewer
 * closes: the address already names it (replaced while paging), so the route
 * is told to read the address again.
 */
export function PanePicture({ item, src }: { item: WebShelfItem; src: string }) {
  const { t } = useTranslation("shelf");
  // The pane on its way out takes its viewer, and the viewer's keys, with it.
  const present = useIsPresent();
  const [full, setFull] = useState(false);
  const pictures = useShelfPictures(item, full && present ? src : undefined);
  const close = () => {
    setFull(false);
    if (window.location.hash !== shelfHash(item.name, item.folder ?? null)) window.dispatchEvent(new HashChangeEvent("hashchange"));
  };
  return <>
    <button type="button" onClick={() => setFull(true)} aria-label={t("pane.viewPicture", { title: item.title })} data-shelf-picture=""
      className="grid size-full cursor-zoom-in place-items-center overflow-auto rounded-xl border bg-muted/30 p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
      <img src={src} alt={item.title} className="max-h-full max-w-full object-contain" /></button>
    {createPortal(<Lightbox src={pictures.src} pictures={pictures.pictures} resolve={pictures.resolve} onShow={pictures.show} onClose={close} />, document.body)}
  </>;
}
