import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m, useIsPresent } from "motion/react";
import { BookOpen, Brain, Check, Clock, Coins, Cpu, FolderOpen, Gauge, House, Library, ListChecks, ListTodo, MessageCircle, Moon, Pin, Plug, Search, Server, Settings2, ShieldCheck, Sparkles, Sun, SunMoon, X, type LucideIcon } from "lucide-react";
import type { WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import type { View } from "./app-header.js";
import { createCompositionGuard } from "./compose-keys.js";
import { focusOrigin } from "./input-modality.js";
import { trapTab } from "./layers.js";
import { entrance, FADE, popMotion } from "./motion.js";
import { pinOwnerFirst } from "./session-order.js";
import { STUDY_PAGES, studyLabel, studyPagesShown, type StudyPage } from "./study-data.js";
import type { Theme } from "./theme.js";
import { useTranslation } from "./i18n/index.js";

/** Each Study page its own mark, so the eight rows are told apart at a glance. */
const STUDY_ICONS: Record<StudyPage, LucideIcon> = { todos: ListTodo, memory: Brain, files: FolderOpen, context: Gauge, model: Cpu, cost: Coins, cron: Clock, mcp: Plug, skills: Sparkles, machine: Server, groups: ShieldCheck, config: Settings2 };

// i18n-dynamic: common:nav.*
// i18n-dynamic: common:theme.*
// i18n-dynamic: common:command.group.*

type CommandGroupKey = "navigation" | "study" | "conversations" | "actions";

export interface CommandItem {
  id: string;
  group: CommandGroupKey;
  label: string;
  keywords?: string;
  icon: ReactNode;
  active?: boolean;
  badge?: string;
  onSelect: () => void;
}

const GROUP_ORDER: readonly CommandGroupKey[] = ["navigation", "study", "conversations", "actions"];

/** Matches every whitespace-separated term against label + keywords (case-insensitive). */
export function filterCommands(items: readonly CommandItem[], query: string): CommandItem[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items.filter((item) => {
    const haystack = `${item.label} ${item.keywords ?? ""} ${item.badge ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** Highlights matched query terms inside a command label without altering its textContent. */
function highlightMatch(label: string, query: string): ReactNode {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return label;
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  const parts = label.split(pattern);
  if (parts.length === 1) return label;
  return parts.map((part, i) => i % 2 === 1
    ? <mark key={i} className="rounded-[3px] bg-primary/15 font-medium text-foreground">{part}</mark>
    : part);
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: View;
  study: StudyPage | null;
  sessions: WebSession[];
  ownerId: string | null;
  selectedSessionId: string;
  theme: Theme;
  onNavigate: (target: View) => void;
  onStudyPage: (page: StudyPage) => void;
  onOpenSession: (id: string) => void;
  onTheme: (theme: Theme) => void;
  onToggleTasks: () => void;
}

/**
 * CSP-safe `⌘K` / `Ctrl+K` quick-jump command palette: switch workspace views,
 * Study sections, conversations, theme, or Tasks panel from the keyboard without
 * adding visual chrome (or memo/JSX work) when closed.
 */
export function CommandPalette(props: CommandPaletteProps) {
  if (typeof document === "undefined") return null;
  // Its chunk loads on the first ⌘K, so it first mounts already open: it still rises in (AnimatePresence's
  // `initial` plays on that first mount). Closing, it stays mounted until its exit has played; reopened
  // meanwhile, it springs back from where it is.
  return createPortal(<AnimatePresence>{props.open && <CommandPaletteDialog key="palette" {...props} />}</AnimatePresence>, document.body);
}

/** The palette's card: drops in a few pixels as it grows. */
const cardMotion = () => popMotion(0.97, -8);

function CommandPaletteDialog({
  onOpenChange,
  view,
  study,
  sessions,
  ownerId,
  selectedSessionId,
  theme,
  onNavigate,
  onStudyPage,
  onOpenSession,
  onTheme,
  onToggleTasks,
}: CommandPaletteProps) {
  // Open while present: once closed it only plays its exit (focus, inert and the keys are let go at once).
  const open = useIsPresent();
  const { t } = useTranslation(["common", "study"]);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const ime = useRef(createCompositionGuard());

  const close = () => onOpenChange(false);
  const closeRef = useRef(close);
  closeRef.current = close;

  const items = useMemo<CommandItem[]>(() => {
    const run = (fn: () => void) => () => { fn(); closeRef.current(); };
    const navItems: CommandItem[] = [
      { id: "nav-conversation", group: "navigation", label: t("nav.conversation"), keywords: "chat dm", icon: <MessageCircle className="size-4" strokeWidth={1.75} />, active: view === "conversation" && sessions.find((s) => s.id === selectedSessionId)?.kind !== "space", onSelect: run(() => onNavigate("conversation")) },
      { id: "nav-home", group: "navigation", label: t("nav.home"), keywords: "room 3d", icon: <House className="size-4" strokeWidth={1.75} />, active: view === "home", onSelect: run(() => onNavigate("home")) },
      { id: "nav-shelf", group: "navigation", label: t("nav.shelf"), keywords: "artifacts made documents pages 书架", icon: <Library className="size-4" strokeWidth={1.75} />, active: view === "shelf", onSelect: run(() => onNavigate("shelf")) },
      { id: "nav-study", group: "navigation", label: t("nav.study"), keywords: "workspace settings", icon: <BookOpen className="size-4" strokeWidth={1.75} />, active: view === "study", onSelect: run(() => onNavigate("study")) },
    ];
    const studyItems: CommandItem[] = studyPagesShown(STUDY_PAGES, sessions.filter((s) => s.kind === "space" && s.project)).map((page) => ({
      id: `study-${page}`,
      group: "study",
      label: studyLabel(page),
      keywords: `${t("nav.study")} ${page}`,
      icon: (() => { const Icon = STUDY_ICONS[page]; return <Icon className="size-4" strokeWidth={1.75} />; })(),
      active: view === "study" && study === page,
      onSelect: run(() => onStudyPage(page)),
    }));
    const sessionItems: CommandItem[] = pinOwnerFirst(sessions, ownerId).map((s) => ({
      id: `session-${s.id}`,
      group: "conversations",
      label: s.title,
      keywords: s.kind === "group" ? t("sidebar.readOnlyTag") : s.kind === "space" ? t("sidebar.spaceTag") : t("sidebar.mainTag"),
      icon: s.id === ownerId ? <Pin className="size-4 text-primary" strokeWidth={1.75} /> : <MessageCircle className="size-4" strokeWidth={1.75} />,
      active: view === "conversation" && selectedSessionId === s.id,
      badge: s.id === ownerId ? t("sidebar.mainTag") : s.kind === "group" ? t("sidebar.readOnlyTag") : s.kind === "space" ? t("sidebar.spaceTag") : undefined,
      onSelect: run(() => onOpenSession(s.id)),
    }));
    const actionItems: CommandItem[] = [
      { id: "action-tasks", group: "actions", label: t("command.toggleTasks"), keywords: "tasks rail subagents", icon: <ListChecks className="size-4" strokeWidth={1.75} />, onSelect: run(onToggleTasks) },
      { id: "theme-system", group: "actions", label: t("theme.system"), keywords: "theme color", icon: <SunMoon className="size-4" strokeWidth={1.75} />, active: theme === "system", onSelect: run(() => onTheme("system")) },
      { id: "theme-light", group: "actions", label: t("theme.light"), keywords: "theme color", icon: <Sun className="size-4" strokeWidth={1.75} />, active: theme === "light", onSelect: run(() => onTheme("light")) },
      { id: "theme-dark", group: "actions", label: t("theme.dark"), keywords: "theme color", icon: <Moon className="size-4" strokeWidth={1.75} />, active: theme === "dark", onSelect: run(() => onTheme("dark")) },
    ];
    return [...navItems, ...studyItems, ...sessionItems, ...actionItems];
  }, [t, view, study, sessions, ownerId, selectedSessionId, theme, onNavigate, onStudyPage, onOpenSession, onTheme, onToggleTasks]);

  const filtered = useMemo(() => filterCommands(items, query), [items, query]);
  const grouped = useMemo(() => {
    const map = new Map<CommandGroupKey, Array<{ item: CommandItem; flatIndex: number }>>();
    filtered.forEach((item, flatIndex) => {
      const list = map.get(item.group) ?? [];
      list.push({ item, flatIndex });
      map.set(item.group, list);
    });
    return GROUP_ORDER.filter((key) => map.has(key)).map((key) => ({ key, entries: map.get(key)! }));
  }, [filtered]);

  useEffect(() => { setSelectedIndex(0); }, [query, open]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const previous = focusOrigin();
    const page = document.getElementById("root");
    const hadInert = page?.hasAttribute("inert") ?? false;
    if (!hadInert) page?.setAttribute("inert", "");
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return; // The input method's own key.
      if (event.key === "Escape") { event.preventDefault(); closeRef.current(); return; }
      if (event.key === "Tab" && dialogRef.current) trapTab(dialogRef.current, event);
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); if (!hadInert) page?.removeAttribute("inert"); previous?.focus(); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedIndex]);

  const clampedIndex = filtered.length ? Math.min(selectedIndex, filtered.length - 1) : -1;
  const activeOptionId = clampedIndex >= 0 ? `${listId}-opt-${filtered[clampedIndex]!.id}` : undefined;

  return (
    <m.div data-slot="command-overlay" data-state={open ? "open" : "closed"} onClick={close}
      initial={entrance({ opacity: 0 })} animate={{ opacity: 1, transition: FADE.in }} exit={{ opacity: 0, transition: FADE.out }}
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#1a1612]/40 px-4 pt-[min(16vh,120px)] pb-6 backdrop-blur-[2px] dark:bg-black/50 data-[state=closed]:pointer-events-none">
      <m.div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("command.trigger")}
        data-slot="command-dialog" data-state={open ? "open" : "closed"}
        onClick={(e) => e.stopPropagation()} {...cardMotion()}
        className="flex max-h-[min(480px,72dvh)] w-full max-w-[520px] flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-2xl">
        <div className="flex items-center gap-2.5 border-b px-3.5 py-2.5">
          <Search className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <input ref={inputRef} type="text" role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={activeOptionId}
            aria-label={t("command.placeholder")} placeholder={t("command.placeholder")} value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => ime.current.start()} onCompositionEnd={() => ime.current.end()} onKeyUp={() => ime.current.keyUp()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowDown" && filtered.length) { e.preventDefault(); setSelectedIndex((i) => (i + 1) % filtered.length); }
              else if (e.key === "ArrowUp" && filtered.length) { e.preventDefault(); setSelectedIndex((i) => (i - 1 + filtered.length) % filtered.length); }
              else if (clampedIndex >= 0 && ime.current.shouldSubmit({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })) { e.preventDefault(); filtered[clampedIndex]!.onSelect(); }
            }}
            className="h-7 min-w-0 flex-1 bg-transparent text-body text-foreground placeholder:text-muted-foreground focus:outline-none max-phone:text-title" />
          {query && <button type="button" data-press="icon" aria-label={t("command.closeLabel")} onClick={() => setQuery("")}
            className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-[color,background-color,scale] hover:bg-hover hover:text-foreground">
            <X className="size-3.5" strokeWidth={1.75} /></button>}
        </div>
        <div ref={listRef} id={listId} role="listbox" className="min-h-0 flex-1 overflow-y-auto p-1.5 pb-2.5 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">
          {grouped.length === 0 ? (
            <p className="py-8 text-center text-ui text-muted-foreground">{t("command.empty")}</p>
          ) : grouped.map(({ key, entries }, groupIdx) => (
            <div key={key} role="group" aria-label={t(`command.group.${key}`)} className={cn(groupIdx > 0 && "mt-1.5 border-t pt-1.5")}>
              <p className="eyebrow px-2.5 py-1.5">{t(`command.group.${key}`)}</p>
              {entries.map(({ item, flatIndex }) => {
                const selected = flatIndex === clampedIndex;
                return <button key={item.id} id={`${listId}-opt-${item.id}`} type="button" data-press="row" role="option" aria-selected={selected} data-selected={selected || undefined}
                  onMouseEnter={() => setSelectedIndex(flatIndex)}
                  onClick={item.onSelect}
                  className={cn("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-ui transition-colors",
                    selected ? "bg-accent text-accent-foreground" : "text-foreground/85 hover:bg-accent/60")}>
                  <span className={cn("flex size-5 shrink-0 items-center justify-center transition-colors", selected ? "text-foreground" : "text-muted-foreground")} aria-hidden="true">{item.icon}</span>
                  <span className="min-w-0 flex-1 truncate">{highlightMatch(item.label, query)}</span>
                  {item.badge && <Badge variant="label">{item.badge}</Badge>}
                  {item.active && <Check className="size-3.5 shrink-0 text-primary" strokeWidth={2} aria-hidden="true" />}
                </button>;
              })}
            </div>
          ))}
        </div>
        <div aria-hidden="true" className="flex items-center justify-between border-t bg-muted/35 px-3.5 py-2 text-micro text-muted-foreground">
          <span className="inline-flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd><span className="ml-1">{t("command.hintMove")}</span></span>
          <span className="inline-flex items-center gap-3">
            <span className="inline-flex items-center gap-1"><Kbd>↵</Kbd><span className="ml-1">{t("command.hintOpen")}</span></span>
            <span className="inline-flex items-center gap-1"><Kbd>ESC</Kbd><span className="ml-1">{t("command.hintClose")}</span></span>
          </span>
        </div>
      </m.div>
    </m.div>
  );
}
