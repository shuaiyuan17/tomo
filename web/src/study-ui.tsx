import { createContext, useContext, type ComponentProps, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Ellipsis } from "lucide-react";
import type { WebBootstrap } from "./api.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Empty as EmptyCard, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Resource } from "./study-data.js";
import { useTranslation } from "./i18n/index.js";
import { useWaitShown } from "./motion.js";

// i18n-dynamic: study:error.*

/**
 * What the Study's pages share: how a page is laid out, a resource's loading / error state, an empty page,
 * and what a write needs.
 *
 * A page stands on the paper itself, with no cards (web/AGENTS.md, "Edges"). Its text starts `gutter` in from
 * the column's edge, so a row's hover tint has room on both sides of its words; sections are told apart by
 * space and a `SectionHeading`; a list is `row`s; a region that must read as one thing (a form being filled
 * in, a figure) is a `panel`.
 */

/** A page's left and right inset: headings, paragraphs and rows share it, so their words line up. */
export const gutter = "px-3";
/** A caption: the smallest text on a page. */
export const meta = "text-[12px] leading-[17px] text-muted-foreground";
/** One item of a list. Add `rowHover` when the row itself opens something. */
export const row = "rounded-[10px] px-3 py-2.5";
export const rowHover = "cursor-pointer transition-colors hover:bg-foreground/[0.05] focus-visible:outline-offset-0";
/** A region set apart by one step of fill, with no edge. */
export const panel = "rounded-xl bg-block";
/** An icon button in a row or the page header. */
export const iconButton = "grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-[background-color,color,scale] hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=open]:bg-foreground/[0.07] data-[state=open]:text-foreground pointer-coarse:size-9";

/**
 * Caption fragments on one wrapping line, a middle dot between them. The dot stays with the fragment before
 * it, so no line starts with one.
 */
export function MetaLine({ className, children }: { className?: string; children: ReactNode[] }) {
  const parts = children.filter(Boolean);
  if (!parts.length) return null;
  return <span className={cn(meta, "flex flex-wrap items-baseline gap-x-1.5", className)}>
    {parts.map((part, i) => <span key={i} className="inline-flex min-w-0 items-baseline gap-x-1.5">{part}{i < parts.length - 1 && <span aria-hidden="true">·</span>}</span>)}</span>;
}

/** A section's label: one small quiet line, as in the Tasks rail and the Shelf. `count` and `note` follow it, outside the heading itself. */
export function SectionHeading({ id, count, note, className, children }: { id?: string; count?: ReactNode; note?: ReactNode; className?: string; children: ReactNode }) {
  return <div className={cn("mb-0.5 flex min-w-0 items-baseline gap-2 px-3 text-[12px] leading-[18px] text-muted-foreground", className)}>
    <h2 id={id} className="m-0 min-w-0 truncate text-[12px] leading-[18px] font-medium">{children}</h2>
    {count !== undefined && <span className="shrink-0 tabular-nums">{count}</span>}
    {note}
  </div>;
}

/** One line of a row's menu. */
export const menuRow = "rounded-lg py-1.5 text-[13px]";
/**
 * A row's menu, behind one "…" at its end: what is done to the row less often than its own control (done,
 * pause, on / off), and what removes it. The same on every list of the Study, so Delete is always in one place
 * and never a button beside the one that is pressed every day. `open` / `onOpen`: for a row that opens it
 * another way too (a right click).
 */
export function RowMenu({ label, disabled, open, onOpen, button, children, ...hooks }: { label: string; disabled?: boolean; open?: boolean; onOpen?: (open: boolean) => void;
  /** The "…" itself: where the focus goes back to when what the menu opened closes. */ button?: Ref<HTMLButtonElement>; children: ReactNode } & { [hook: `data-${string}`]: string | undefined }) {
  const control: Partial<ComponentProps<typeof DropdownMenu>> = open === undefined ? {} : { open, ...(onOpen ? { onOpenChange: onOpen } : {}) };
  return <DropdownMenu modal={false} {...control}>
    <DropdownMenuTrigger asChild>
      <button ref={button} type="button" data-press="icon" aria-label={label} disabled={disabled} {...hooks} className={cn(iconButton, "disabled:pointer-events-none disabled:opacity-50")}>
        <Ellipsis className="size-4" strokeWidth={1.75} aria-hidden="true" /></button>
    </DropdownMenuTrigger>
    {/* What an item opened (a form, a dialog) keeps the focus it took. */}
    <DropdownMenuContent align="end" className="w-48 rounded-xl p-1" onCloseAutoFocus={(e) => { if (document.activeElement && document.activeElement !== document.body) e.preventDefault(); }}>{children}</DropdownMenuContent>
  </DropdownMenu>;
}

/** Six tints from the page's own palette: a person or a group keeps the one its name falls on. */
const AVATAR_TINTS = [
  "bg-[color-mix(in_oklab,var(--tok-fn)_14%,transparent)] text-(--tok-fn)",
  "bg-[color-mix(in_oklab,var(--tok-kw)_14%,transparent)] text-(--tok-kw)",
  "bg-[color-mix(in_oklab,var(--tok-type)_14%,transparent)] text-(--tok-type)",
  "bg-[color-mix(in_oklab,var(--tok-num)_14%,transparent)] text-(--tok-num)",
  "bg-[color-mix(in_oklab,var(--tok-str)_14%,transparent)] text-(--tok-str)",
  "bg-[color-mix(in_oklab,var(--tok-prop)_14%,transparent)] text-(--tok-prop)",
] as const;
const EMOJI = /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/u;
const LETTER = /^\p{Script=Latin}/u;
/**
 * What stands in an avatar for a name: the emoji it starts with, else two Latin initials ("Haoqiang Lyu" → HL,
 * so three people on one letter still differ), else its first character. A name of two or three words is a
 * person's, first and last; a longer one is a title, read from its start.
 */
export function avatarMark(name: string): string {
  const text = name.trim();
  const emoji = EMOJI.exec(text)?.[0];
  if (emoji) return emoji;
  const words = text.split(/\s+/).filter(Boolean);
  const first = Array.from(words[0] ?? "")[0] ?? "";
  const other = words.length > 3 ? words[1]! : words.length > 1 ? words.at(-1)! : "";
  const second = Array.from(other)[0] ?? "";
  return (LETTER.test(first) && LETTER.test(second) ? first + second : first).toUpperCase();
}
/** A person or a group as a round mark: `size` in the list it stands in. `children` in place of the name's mark (an icon for a group with no name). */
export function Avatar({ name, size = "row", className, children }: { name: string; size?: "row" | "list" | "side"; className?: string; children?: ReactNode }) {
  const mark = children === undefined ? avatarMark(name) : "";
  // The order of the letters counts: names of the same letters, or the same sum, do not share a tint for that.
  const tint = AVATAR_TINTS[Array.from(name).reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) >>> 0, 7) % AVATAR_TINTS.length];
  return <span aria-hidden="true" className={cn("grid shrink-0 place-items-center rounded-full font-serif font-semibold", children === undefined && name ? tint : "bg-foreground/[0.07] text-muted-foreground",
    size === "row" ? "mt-0.5 size-9" : size === "list" ? "size-7" : "size-6",
    Array.from(mark).length > 1 && !EMOJI.test(mark) ? (size === "row" ? "text-[13px] tracking-[0.01em]" : "text-[10.5px]") : size === "row" ? "text-[15px]" : "text-[12px]", className)}>{children ?? mark}</span>;
}

/** Where a page's own actions go: the Study's header, beside Refresh. */
export const StudyHeader = createContext<HTMLElement | null>(null);
/** A page's own actions (New job, Add a server), shown in the Study's header. */
export function HeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(StudyHeader);
  return slot ? createPortal(children, slot) : null;
}

const ERRORS: Record<string, "error.memory_not_found" | "error.memory_limit" | "error.memory_invalid_path" | "error.cron_unavailable" | "error.config_invalid" | "error.config_unavailable" | "error.session_not_found" | "error.request_limit"> = {
  memory_not_found: "error.memory_not_found", memory_limit: "error.memory_limit",
  memory_invalid_path: "error.memory_invalid_path", cron_unavailable: "error.cron_unavailable",
  config_invalid: "error.config_invalid", config_unavailable: "error.config_unavailable",
  session_not_found: "error.session_not_found", request_limit: "error.request_limit",
};

/** Default structured skeleton while a Study resource loads (delayed by `motion-wait` so quick reads never flash). */
function StudyListSkeleton({ rows = 3 }: { rows?: number }) {
  const { t } = useTranslation("common");
  return <div className="motion-wait" role="status">
    <span className="sr-only">{t("state.loading")}</span>
    {Array.from({ length: rows }, (_, i) => <div key={i} aria-hidden="true" className={row}>
      <Skeleton className="h-4 w-44 max-w-full" />
      <Skeleton className="mt-2 h-3 w-72 max-w-full" />
      <Skeleton className="mt-2 h-3 w-28" />
    </div>)}
  </div>;
}

/** A resource's skeleton while it loads, then what it holds (or why not): faded in when the skeleton had shown (useWaitShown). */
export function Status({ resource, empty, skeleton, children }: { resource: Resource<unknown>; empty?: ReactNode; skeleton?: ReactNode; children?: ReactNode }) {
  const { t } = useTranslation(["study", "common"]);
  const fade = useWaitShown(resource.state === "loading");
  if (resource.state === "loading") return <>{skeleton ?? <StudyListSkeleton />}</>;
  const shown = resource.state === "error" ? <Alert variant="destructive">
    <AlertCircle aria-hidden="true" />
    <AlertDescription>{ERRORS[resource.code] ? t(ERRORS[resource.code]!) : t("error.other")}</AlertDescription>
  </Alert> : <>{empty ?? children}</>;
  return <div className={fade ? "motion-fade" : undefined}>{shown}</div>;
}

export function Empty({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return <EmptyCard className="border-0 bg-transparent py-14 shadow-none">
    <EmptyHeader>
      {icon && <EmptyMedia variant="icon" className="border-0 bg-foreground/[0.05]">{icon}</EmptyMedia>}
      <EmptyDescription>{children}</EmptyDescription>
    </EmptyHeader>
  </EmptyCard>;
}

/** What a Study write needs: the page's bootstrap (CSRF token, daemon epoch) and a way to refresh it. */
export interface Mutator { bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap>; live: boolean }
