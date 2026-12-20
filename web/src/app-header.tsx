import { memo, type ReactNode, type Ref } from "react";
import { ListChecks, MessageCircle, Monitor, PanelLeft, Search, ShieldCheck } from "lucide-react";
import { AnimatePresence, m } from "motion/react";
import { Button } from "@/components/ui/button";
import { RollingCount } from "@/components/ui/icon-swap";
import { Kbd } from "@/components/ui/kbd";
import { Separator } from "@/components/ui/separator";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { WebConnection } from "./use-web.js";
import { badgeMotion, INSTANT_EXIT, useSettled } from "./motion.js";
import { useTranslation } from "./i18n/index.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: common:connection.*

export type View = "conversation" | "home" | "shelf" | "study";

/** Tomo's mark: one open stroke. */
export function Mark({ className }: { className?: string }) {
  return <svg className={cn("size-10 shrink-0 fill-none stroke-primary stroke-2 [stroke-linecap:round]", className)} viewBox="0 0 40 40" aria-hidden="true"><path d="M 32 14 C 36 20, 32 32, 20 32 C 8 32, 5 22, 10 14 C 14 7, 26 6, 30 12" /></svg>;
}

/**
 * What the Tasks button's badge counts: the sub-sessions that ask the owner something while there
 * are any (drawn in the warn colour: the rail may be closed, and those wait on them), else what is
 * running. Nothing when neither.
 */
export function tasksBadge({ asking, running }: { asking: number; running: number }): { count: number; kind: "asking" | "running" } | undefined {
  return asking > 0 ? { count: asking, kind: "asking" } : running > 0 ? { count: running, kind: "running" } : undefined;
}

/** A layer toggle in the top bar (pressed while its layer is open). */
interface Toggle { ref: Ref<HTMLButtonElement>; pressed: boolean; onToggle: () => void }

/**
 * 32px on a desktop, 36px where a finger taps (a phone, or any touch screen), inside the 45px bar;
 * there an invisible 4px margin (::after) still gives each a 44px target, and the toggles sit 8px
 * apart so those targets meet without overlapping.
 */
const touchTarget = "max-phone:after:absolute max-phone:after:-inset-1 max-phone:after:content-[''] pointer-coarse:after:absolute pointer-coarse:after:-inset-1 pointer-coarse:after:content-['']";
const toggleClass = "relative size-8 shrink-0 rounded-lg text-foreground max-phone:size-9 pointer-coarse:size-9 " + touchTarget + " hover:bg-foreground/[0.07] aria-pressed:bg-foreground/[0.11] aria-pressed:hover:bg-foreground/[0.14] [&_svg:not([class*='size-'])]:size-[18px]";

const CONNECTION_LABELS = {
  live: "connection.live", locked: "connection.locked", connecting: "connection.connecting", reconnecting: "connection.reconnecting",
} as const satisfies Record<WebConnection, string>;

const COMMAND_SHORTCUT = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "⌘K" : "Ctrl+K";

/**
 * The top bar, 45px on every screen: the phone menu button, the wordmark, the
 * name of where you are (one line, nothing under it), and the layer toggles
 * (quick jump, the conversation beside Home's room, Tasks, the screen) with
 * the connection state.
 */
export const AppHeader = memo(function AppHeader({ headerRef, title, menu, chat, tasks, screen, permissions, onCommand, connection }: {
  headerRef: Ref<HTMLElement>;
  /** Where you are: the page's name, or the group being read. */
  title: string;
  menu: Toggle;
  /** Home only: the conversation beside the room, with a dot for a reply not seen yet. */
  chat?: Toggle & { unread: boolean };
  /** `asking`: sub-sessions that ask the owner something. While there are any the badge counts those, in the warn colour; else what is running. */
  tasks: Toggle & { running: number; asking: number };
  /** Offered with the owner conversation only. */
  screen?: Toggle;
  /** While a group is read: where its permissions are set, a link into the Study. */
  permissions?: string;
  /** Opens the `⌘K` quick-jump command palette. */
  onCommand?: () => void;
  connection: WebConnection;
}) {
  const { t } = useTranslation();
  // The count the page loads with just shows; one that changes after rolls.
  const settled = useSettled(connection === "live");
  const badge = tasksBadge(tasks);
  return <header ref={headerRef} data-testid="app-header" data-intro="shell" className="relative z-10 flex h-(--app-header) shrink-0 items-center gap-3 border-b px-5 pt-[env(safe-area-inset-top)] max-overlay:px-4 max-phone:gap-2 max-phone:px-2.5">
    <Tip label={t("header.menu")} side="bottom">
      <Button ref={menu.ref} variant="ghost" size="icon" aria-expanded={menu.pressed} aria-controls="sidebar" aria-label={t("header.menuLabel")}
        onClick={menu.onToggle}
        className={cn(touchTarget, "relative hidden size-9 shrink-0 rounded-lg text-foreground hover:bg-foreground/[0.07] aria-expanded:bg-foreground/[0.11] max-phone:inline-flex [&_svg:not([class*='size-'])]:size-[18px]")}><PanelLeft strokeWidth={1.75} /></Button>
    </Tip>
    {/* On a phone the mark alone stands for the wordmark: the bar has no room for both it and the page's name. */}
    <a className="flex shrink-0 items-center gap-1.5 font-serif text-[21px] leading-none tracking-[-0.8px] text-foreground no-underline" href="/" aria-label={t("header.homeLink")}>
      <Mark className="size-6" /><span className="max-phone:sr-only">tomo<span className="text-primary">.</span></span></a>
    <Separator orientation="vertical" className="h-4" />
    <span data-testid="header-title" data-intro="title" className="min-w-0 truncate text-[13px] text-muted-foreground" title={title}>{title}</span>
    <div className="ml-auto flex shrink-0 items-center gap-0.5 max-phone:gap-2 pointer-coarse:gap-2">
      {onCommand && <Tip label={<span className="inline-flex items-center gap-1.5">{t("command.trigger")}<Kbd className="h-4 border-background/25 bg-background/15 px-1 text-[10px] text-background">{COMMAND_SHORTCUT}</Kbd></span>} side="bottom">
        <Button type="button" variant="ghost" size="sm" aria-label={t("command.trigger")} onClick={onCommand}
          className={cn(touchTarget, "relative mr-1 h-7 gap-1.5 rounded-lg border border-border/60 bg-transparent px-2 text-xs text-muted-foreground hover:border-border hover:bg-foreground/[0.05] hover:text-foreground max-phone:mr-0 max-phone:size-9 max-phone:border-transparent max-phone:px-0 pointer-coarse:size-9 pointer-coarse:border-transparent pointer-coarse:px-0")}>
          <Search className="size-3.5 max-phone:size-[18px] pointer-coarse:size-[18px]" strokeWidth={1.75} />
          <Kbd className="h-auto min-w-0 border-0 bg-transparent p-0 text-[11px] font-normal text-muted-foreground/80 shadow-none max-phone:hidden pointer-coarse:hidden">{COMMAND_SHORTCUT}</Kbd>
        </Button>
      </Tip>}
      {chat && <ToggleButton toggle={chat} controls="conversation" title={t("nav.conversation")} label={chat.unread ? t("header.chatUnread") : t("header.chat")}>
        <MessageCircle strokeWidth={1.75} />
        {chat.unread && <span aria-hidden="true" data-testid="chat-unread" className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-background" />}
      </ToggleButton>}
      {permissions && <Tip label={t("header.permissions")} side="bottom">
        <Button asChild variant="ghost" size="icon" className={toggleClass}><a href={permissions} aria-label={t("header.permissions")}><ShieldCheck strokeWidth={1.75} /></a></Button>
      </Tip>}
      <ToggleButton toggle={tasks} controls="tasks-rail" title={t("header.tasks")}
        label={tasks.asking ? (tasks.running ? t("header.tasksAskingRunning", { count: tasks.asking, running: tasks.running }) : t("header.tasksAsking", { count: tasks.asking }))
          : tasks.running ? t("header.tasksRunning", { count: tasks.running }) : t("header.tasks")}>
        <ListChecks strokeWidth={1.75} />
        <AnimatePresence initial={false}>{badge && <m.span key="badge" aria-hidden="true" data-testid="tasks-badge" data-badge={badge.kind}
          {...badgeMotion()} {...(settled ? undefined : { initial: false, exit: INSTANT_EXIT })}
          className={cn("absolute -top-0.5 -right-0.5 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-semibold ring-2 ring-background transition-colors duration-200",
            badge.kind === "asking" ? "bg-warn text-background" : "bg-primary text-primary-foreground")}><RollingCount key={badge.kind} value={badge.count} quiet={!settled} /></m.span>}</AnimatePresence>
      </ToggleButton>
      {screen && <ToggleButton toggle={screen} controls="screen-window" title={t("header.screen")} label={t("header.screenLabel")}><Monitor strokeWidth={1.75} /></ToggleButton>}
      <span role="status" data-connection={connection} className="ml-1.5 flex items-center gap-2 tracking-[0.02em] text-xs text-muted-foreground max-phone:ml-0.5">
        <i className={cn("size-1.5 shrink-0 rounded-full border border-muted-foreground", connection === "live" && "border-primary bg-primary ring-2 ring-primary/20", connection !== "live" && connection !== "locked" && "animate-pulse border-warn bg-warn/40")} />
        {/* Connected, the dot says it (the words stay for screen readers). Otherwise the words show: beside the dot on a wide screen;
            on a phone, which has no room in the bar, they hang just under it, whole, and taps go through them to what is under. */}
        <span data-testid="connection-words" className={cn("whitespace-nowrap", connection === "live" ? "sr-only"
          : "max-phone:pointer-events-none max-phone:absolute max-phone:top-full max-phone:right-2.5 max-phone:mt-1.5 max-phone:rounded-full max-phone:border max-phone:bg-card max-phone:px-2.5 max-phone:py-1 max-phone:shadow-xs")}>{t(CONNECTION_LABELS[connection])}</span></span>
    </div>
  </header>;
});

function ToggleButton({ toggle, controls, title, label, children }: { toggle: Toggle; controls: string; title: string; label: string; children: ReactNode }) {
  return <Tip label={title} side="bottom">
    <Button ref={toggle.ref} variant="ghost" size="icon" aria-pressed={toggle.pressed} aria-controls={controls}
      aria-label={label} onClick={toggle.onToggle} className={toggleClass}>{children}</Button>
  </Tip>;
}
