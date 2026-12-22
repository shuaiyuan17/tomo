import { Fragment, memo, useId, useMemo, useRef, type Ref } from "react";
import { BookOpen, ChevronsUpDown, House, Library, MessageCircle, Moon, Pin, Sun, SunMoon } from "lucide-react";
import type { WebSession } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { Tip } from "@/components/ui/tooltip";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { View } from "./app-header.js";
import { CompactButton } from "./compact-button.js";
import { PlanUsage } from "./plan-usage.js";
import { SpacesSection } from "./spaces.js";
import { pickerSessions as pickerList } from "./session-order.js";
import type { Theme } from "./theme.js";
import { useWebSelector, type WebState, type WebStore } from "./use-web.js";
import { useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { useIntro } from "./intro.js";
import { cn } from "@/lib/utils";

// i18n-dynamic: common:nav.*
// i18n-dynamic: common:theme.*

const THEMES = [["system", "theme.system", SunMoon], ["light", "theme.light", Sun], ["dark", "theme.dark", Moon]] as const;
const NAVIGATION = [["conversation", "nav.conversation", MessageCircle], ["home", "nav.home", House], ["shelf", "nav.shelf", Library], ["study", "nav.study", BookOpen]] as const;

/**
 * The sidebar: where to go (conversation, Home, the Shelf, the Study), which
 * conversation, its context window, plan usage and the theme. At phone width
 * it is a drawer (a modal layer) behind the top bar's menu button.
 */
export const Sidebar = memo(function Sidebar({ sidebarRef, view, onNavigate, drawer, drawerShown, drawerMounted, phone, inert, sessions, ownerId, session, onSelect, onOpenSpace, closeDrawer, theme, onTheme, store }: {
  sidebarRef: Ref<HTMLElement>; view: View; onNavigate: (view: View) => void;
  /** Open as the phone drawer. */ drawer: boolean;
  /** The drawer is in its open position: one frame after `drawer`, so it slides in rather than appearing (useMountedFor). */ drawerShown?: boolean;
  /** True while the phone drawer is open or animating closed (prevents fly-out when resizing past 600px). */ drawerMounted?: boolean;
  phone: boolean; inert: boolean;
  sessions: WebSession[]; ownerId: string | null; session?: WebSession; onSelect: (id: string) => void;
  /** Show this space's conversation. */ onOpenSpace: (id: string) => void;
  /** Closes the drawer; `refocus` hands focus back to the menu button. */ closeDrawer: (refocus: boolean) => void;
  theme: Theme; onTheme: (theme: Theme) => void;
  store: WebStore;
}) {
  const { t } = useTranslation();
  const intro = useIntro(sessions.length > 0, 160);
  // The highlight of the current place and of the theme: each one shared element, gliding to the new choice.
  const navPill = useId(), themePill = useId();
  // One current place: a space's conversation is the space's row, not "Conversation".
  const currentSpace = view === "conversation" && session?.kind === "space" ? session.id : undefined;
  const currentPlace = currentSpace === undefined ? view : undefined;
  return <aside ref={sidebarRef} id="sidebar" data-intro="shell" data-state={(drawerShown ?? drawer) ? "open" : "closed"} {...(drawer ? { role: "dialog", "aria-modal": true } : {})}
    className={`flex w-[272px] shrink-0 flex-col gap-1 overflow-y-auto bg-(--sidebar-surface) px-4 pt-4 pb-4 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin] max-overlay:w-[232px] max-overlay:px-3.5 max-[800px]:w-[204px] max-[800px]:px-3 max-phone:fixed max-phone:top-(--app-header) max-phone:bottom-0 max-phone:left-0 max-phone:z-30 max-phone:w-[min(320px,86vw)] max-phone:bg-background max-phone:px-4 max-phone:pt-4 max-phone:pb-[max(1.25rem,env(safe-area-inset-bottom))] max-phone:shadow-2xl max-phone:data-[state=closed]:-translate-x-full max-phone:data-[state=closed]:shadow-none${drawerMounted ? " max-phone:transition-[translate,box-shadow] max-phone:duration-[220ms]" : ""}`}
    aria-label={t("sidebar.label")} inert={inert || (phone && !drawer)} aria-hidden={phone && !drawer ? true : undefined}>
    <nav aria-label={t("sidebar.workspace")} data-intro="title" className="isolate mb-6 flex flex-col gap-0.5">
      {NAVIGATION.map(([target, label, Icon]) =>
        <Button key={label} variant="ghost" data-press="row" aria-current={currentPlace === target ? "page" : undefined} onClick={() => { onNavigate(target); if (drawer) closeDrawer(false); }}
          className="relative h-8 justify-start gap-2.5 rounded-lg px-2.5 text-[13px] font-normal text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground aria-[current=page]:bg-transparent aria-[current=page]:font-medium aria-[current=page]:text-foreground max-phone:h-10 max-phone:text-[14px]">
          {currentPlace === target && <SelectionPill layoutId={navPill} selected={target} radius={12} className="bg-foreground/[0.08]" />}
          <Icon strokeWidth={1.75} className={selectionContent} /><span className={selectionContent}>{t(label)}</span></Button>)}
    </nav>
    {/* What was loaded (the conversations, the context window, plan usage): the entrance's last layer. */}
    <div {...intro} className={cn("flex grow flex-col gap-1", intro.className)}>
      <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
        <p className="eyebrow">{t("sidebar.conversations")}</p>
        <span id="session-label" className="sr-only">{t("sidebar.session")}</span>
        {session?.kind === "group" && <Badge variant="outline" className="rounded-md tracking-[0.02em] text-[11px] font-normal text-muted-foreground">{t("sidebar.readOnly")}</Badge>}
      </div>
      <SessionPicker sessions={sessions} ownerId={ownerId} session={session} onSelect={onSelect} drawer={drawer} closeDrawer={closeDrawer} />
      {session?.kind === "group" && <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">{t("sidebar.groupNote")}</p>}
      <SpacesSection store={store} sessions={sessions} current={currentSpace} pill={navPill} onOpen={(id) => { onOpenSpace(id); if (drawer) closeDrawer(false); }} />
      <ConnectedContextWindow session={session} store={store} />
      <ConnectedPlanUsage store={store} />
      {/* Theme: pinned to the bottom of the sidebar (and of the phone drawer). */}
      <div className="mt-auto flex items-center justify-between gap-3 px-0.5 pt-6 max-phone:mt-6">
        <span className="eyebrow">{t("theme.heading")}</span>
        <ToggleGroup type="single" data-theme-toggle aria-label={t("theme.label")} value={theme} onValueChange={(value) => { if (value) onTheme(value as Theme); }}
          className="isolate rounded-xl bg-foreground/[0.05] p-0.5 max-phone:rounded-[13px]">
          {THEMES.map(([value, label, Icon]) =>
            <Tip key={value} label={t(label)} side="top">
              <span className="inline-flex">
                <ToggleGroupItem value={value} aria-label={t(label)} data-press="icon"
                  className="relative size-7 rounded-[9px]! focus:z-auto focus-visible:z-auto px-0 text-muted-foreground max-phone:size-10 max-phone:rounded-[11px]! hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground [&_svg:not([class*='size-'])]:size-3.5 max-phone:[&_svg:not([class*='size-'])]:size-[18px]">
                  {theme === value && <SelectionPill layoutId={themePill} selected={value} radius={phone ? 11 : 9} className={thumb} />}
                  <Icon strokeWidth={1.75} className={selectionContent} /></ToggleGroupItem>
              </span>
            </Tip>)}
        </ToggleGroup>
      </div>
    </div>
  </aside>;
});

const mainTag = "ml-auto flex shrink-0 items-center gap-1 pl-3 tracking-[0.02em] text-[11px] whitespace-nowrap text-muted-foreground";

/** The conversation picker: the main (owner) session first, set apart; the rest keep the catalog's order. Spaces are not in it: they have their own section. */
function SessionPicker({ sessions, ownerId, session, onSelect, drawer, closeDrawer }: {
  sessions: WebSession[]; ownerId: string | null; session?: WebSession; onSelect: (id: string) => void; drawer: boolean; closeDrawer: (refocus: boolean) => void;
}) {
  // A conversation picked with the pointer: the menu closes without handing focus back to
  // its trigger, which Chromium would then draw with a keyboard focus ring. Keys keep it.
  const pickedByPointer = useRef(false);
  // A pick in the phone drawer: the drawer closed and its menu button took focus already.
  const pickedInDrawer = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation();
  const pickerSessions = useMemo(() => pickerList(sessions, ownerId), [sessions, ownerId]);
  // On a space, the picker names none of its own: the space is lit in its section instead.
  const picked = session?.kind === "space" ? undefined : session;
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild disabled={!pickerSessions.length}>
      <Button ref={trigger} variant="outline" data-press="row" aria-labelledby="session-label session-value"
        className="h-9 w-full min-w-0 justify-between rounded-lg bg-card px-3 text-[13px] max-phone:h-10 font-normal shadow-xs hover:bg-accent">
        <span id="session-value" className="flex min-w-0 flex-1 items-center gap-2">
          <span className={cn("truncate", !picked && session && "text-muted-foreground")} title={picked?.title}>{picked ? picked.kind === "group" ? t("sidebar.groupTitle", { title: picked.title }) : picked.title : session ? t("sidebar.choose") : t("sidebar.noSession")}</span>
          {picked && picked.id === ownerId && <Tip label={t("sidebar.mainSession")}><span data-testid="session-main" role="img" aria-label={t("sidebar.mainSession")} className="ml-auto flex shrink-0 pl-1"><Pin aria-hidden="true" className="size-3.5 text-primary" strokeWidth={2} /></span></Tip>}
        </span>
        <ChevronsUpDown className="text-muted-foreground" /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="w-auto max-w-[min(22rem,calc(100vw-2rem))] min-w-(--radix-dropdown-menu-trigger-width) rounded-xl p-1"
      onPointerDown={() => { pickedByPointer.current = true; }} onKeyDown={() => { pickedByPointer.current = false; }}
      onCloseAutoFocus={(event) => {
        // Focus goes back to the trigger (so Tab continues from there), without a ring after a pointer pick;
        // after a pick in the phone drawer it is already on the menu button (the trigger is inert by now).
        if (pickedInDrawer.current) event.preventDefault();
        else if (pickedByPointer.current) { event.preventDefault(); trigger.current?.focus({ focusVisible: false } as FocusOptions); }
        pickedByPointer.current = false; pickedInDrawer.current = false; }}>
      <DropdownMenuLabel className="px-2 py-1.5 text-[10.5px] font-medium tracking-[0.08em] text-muted-foreground uppercase">{t("sidebar.picker")}</DropdownMenuLabel>
      <DropdownMenuRadioGroup value={picked?.id ?? ""} onValueChange={(value) => { onSelect(value); if (drawer) { pickedInDrawer.current = true; closeDrawer(!pickedByPointer.current); } }}>
        {pickerSessions.map((s, i) => <Fragment key={s.id}>
          <DropdownMenuRadioItem value={s.id} className="rounded-lg py-2 text-[13px]">
            <span className="min-w-0 truncate" title={s.title}>{s.title}</span>
            {s.id === ownerId ? <span className={mainTag}><Pin aria-hidden="true" className="size-3 text-primary" strokeWidth={2} />{t("sidebar.mainTag")}</span>
              : s.kind === "group" && <span className={mainTag}>{t("sidebar.readOnlyTag")}</span>}
          </DropdownMenuRadioItem>
          {s.id === ownerId && i < pickerSessions.length - 1 && <DropdownMenuSeparator />}
        </Fragment>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function ConnectedPlanUsage({ store }: { store: WebStore }) {
  const ready = useWebSelector(store, (s) => !!s.bootstrap);
  const locked = useWebSelector(store, (s) => s.connection === "locked");
  const live = useWebSelector(store, (s) => s.rateLimit);
  const epoch = useWebSelector(store, (s) => s.bootstrap?.epoch);
  return <PlanUsage ready={ready} locked={locked} live={live} epoch={epoch} />;
}

function ConnectedContextWindow({ session, store }: { session?: WebSession; store: WebStore }) {
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const compact = useWebSelector(store, (s) => s.compact);
  const running = useWebSelector(store, (s) => {
    const ownerId = s.bootstrap?.ownerId;
    if (!ownerId) return 0;
    let count = 0;
    for (const task of s.tasks) if (task.sessionId === ownerId && task.state === "running" && !task.ambient) count++;
    return count;
  });
  return <ContextWindowView session={session} bootstrap={bootstrap} refreshBootstrap={store.refreshBootstrap} compact={compact} running={running} />;
}

/** The selected conversation's context window, with Compact for the owner's own. */
const ContextWindowView = memo(function ContextWindowView({ session, bootstrap, refreshBootstrap, compact, running }: {
  session?: WebSession; bootstrap: WebState["bootstrap"]; refreshBootstrap: WebStore["refreshBootstrap"]; compact: WebState["compact"]; running: number;
}) {
  const { t } = useTranslation();
  const usage = session?.stats;
  const ownerId = bootstrap?.ownerId;
  return <section className="mt-7 px-0.5" aria-labelledby="context-heading">
    <div className="mb-2 flex items-center justify-between gap-2"><p className="eyebrow m-0" id="context-heading">{t("context.heading")}</p>
      <CompactButton bootstrap={bootstrap} refresh={refreshBootstrap} ownerSession={!!session && session.id === ownerId}
        running={running} request={compact} /></div>
    {usage?.contextMax ? <>
      <p className="mb-2 text-base tabular-nums" title={usage.contextEstimated ? t("context.estimated") : t("context.reported")}>
        {usage.contextEstimated ? "~" : ""}{formatNumber(usage.contextUsed)} <span className="text-xs text-muted-foreground">/ {formatNumber(usage.contextMax)}</span></p>
      <Progress max={usage.contextMax} value={Math.min(usage.contextUsed, usage.contextMax)} aria-label={t("context.progress")}
        className={cn("h-1.5 bg-foreground/[0.08]", usage.contextUsed / usage.contextMax >= 0.95 ? "[&>[data-slot=progress-indicator]]:bg-destructive" : usage.contextUsed / usage.contextMax >= 0.8 && "[&>[data-slot=progress-indicator]]:bg-warn")} />
    </> : <>
      <p className="mb-2 text-base tabular-nums">{t("context.unavailable")}</p>
      <p className="mt-2 text-[12.5px] leading-relaxed text-muted-foreground">{t("context.empty")}</p>
    </>}
  </section>;
});
