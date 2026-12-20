import { lazy, useCallback, useEffect, useMemo, useRef, useState, type AnimationEvent, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import type { WebSession } from "../../src/web/protocol.js";
import { TooltipProvider } from "@/components/ui/tooltip";
import { markSubsessionDone, messageSubsession, taskAction, type WebBootstrap } from "./api.js";
import { activeSubsessions, askingSubsessions, useSubsessions } from "./subsessions.js";
import { useWebSelector, useWebStore, type WebState, type WebStore } from "./use-web.js";
import { onResume, repaint } from "./resume.js";
import { trackKeyboardViewport } from "./keyboard-viewport.js";
import { trackInputModality } from "./input-modality.js";
import { ActivityEnvProvider, publishSubsessions } from "./activity-env.js";
import { useArrival, useMountedFor } from "./motion.js";
import { startIntro } from "./intro.js";
import { MotionProvider } from "./motion-provider.js";
import { runningCount } from "./tasks.js";
import { studyLabel, useStudyRoute, type StudyPage } from "./study-data.js";
import { applyConfiguredLocale, configuredLocaleUpdate, useTranslation } from "./i18n/index.js";
import { useHomeRoute } from "./home/route.js";
import { sideRoomWidth, useSwapGlide } from "./home/swap-glide.js";
import { useShelfRoute } from "./shelf/route.js";
import "./styles.css";
import { useRailWidth } from "./rail-width.js";
import { AgentNameContext, agentNameOf } from "./agent-name.js";
import { chunk } from "./chunk.js";
import { ChunkBoundary } from "./chunk-boundary.js";
import { AppHeader, type View } from "./app-header.js";
import { Sidebar } from "./sidebar.js";
import { Conversation } from "./conversation.js";
import { useHistory } from "./use-history.js";
import { BESIDE_ROOM_QUERY, OVERLAY_QUERY, PHONE_QUERY, useMediaQuery, useModalLayer, useStoredFlag } from "./layers.js";
import { useTheme } from "./theme.js";

// Secondary views and overlays stay off the chat's first paint: their own chunks, fetched when opened.
// Each through chunk(): tried again while the daemon restarts or the network drops, then ChunkBoundary.
const loadStudy = chunk(() => import("./study.js"));
const loadShelf = chunk(() => import("./shelf/shelf-page.js"));
const loadScreen = chunk(() => import("./screen.js"));
const loadHome = chunk(() => import("./home/home-page.js"));
const loadTasks = chunk(() => Promise.all([import("./tasks-panel.js"), import("./scheduled-section.js")]));
const loadCommand = chunk(() => import("./command-palette.js"));
const Study = lazy(() => loadStudy().then((m) => ({ default: m.Study })));
const ShelfPage = lazy(() => loadShelf().then((m) => ({ default: m.ShelfPage })));
const ScreenWindow = lazy(() => loadScreen().then((m) => ({ default: m.ScreenWindow })));
/**
 * Fetched anyway a moment after the page is up: then the first Tasks or ⌘K
 * opens at once. A failure here is silent; opening the view tries again.
 */
const PRELOAD_AFTER_MS = 1_500;
const preload = () => { for (const load of [loadTasks, loadCommand, loadHome]) load().catch(() => {}); };

const HomePage = lazy(() => loadHome().then((m) => ({ default: m.HomePage })));
const TasksRailContent = lazy(async () => {
  const [{ TasksPanel }, { ScheduledSection }] = await loadTasks();
  return {
    default: function TasksRailContent({ cronRevision, onScheduledNavigate, onReady, ...props }: Omit<Parameters<typeof TasksPanel>[0], "footer"> & { cronRevision: number; onScheduledNavigate: () => void; onReady: () => void }) {
      useEffect(() => { onReady(); }, [onReady]);
      const footer = useMemo(() => <ScheduledSection revision={cronRevision} onNavigate={onScheduledNavigate} />, [cronRevision, onScheduledNavigate]);
      return <TasksPanel {...props} footer={footer} />;
    },
  };
});
const CommandPalette = lazy(() => loadCommand().then((m) => ({ default: m.CommandPalette })));

const scrim = "fixed inset-0 top-(--app-header) z-20 bg-[#1a1612]/25 backdrop-blur-[2px] dark:bg-black/45";
const selectRunningTasks = (state: WebState) => runningCount(state.tasks);

/**
 * Connected wrappers keep volatile SSE slices (`home`, `tasks`, `cronRevision`)
 * scoped to the view that reads them so updates never re-render the app shell.
 */
function ConnectedHome({ store, bootstrap, inert, side }: { store: WebStore; bootstrap?: WebBootstrap; inert: boolean; side: boolean }) {
  const { t } = useTranslation();
  const events = useWebSelector(store, (s) => s.home);
  // While its chunk loads, the placeholder stands where the room will: a side column when it is one.
  return <ChunkBoundary what={t("nav.home")} className={side ? "order-1 min-h-0 w-[clamp(280px,28vw,420px)] shrink-0" : "min-h-0 min-w-0 flex-1"}>
    <HomePage events={events} bootstrap={bootstrap} refresh={store.refreshBootstrap} inert={inert} side={side} />
  </ChunkBoundary>;
}

function ConnectedStudy({ store, page, onPage, session, reload, inert, focus, bootstrap, live }: {
  store: WebStore; page: StudyPage; onPage: (page: StudyPage) => void; session?: WebSession;
  reload: number; inert: boolean; focus: ReturnType<typeof useStudyRoute>[2]; bootstrap?: WebBootstrap; live: boolean;
}) {
  const { t } = useTranslation();
  const cronRevision = useWebSelector(store, (s) => s.cronRevision);
  const mutator = useMemo(() => ({ bootstrap, refresh: store.refreshBootstrap, live }), [bootstrap, store.refreshBootstrap, live]);
  return <ChunkBoundary what={t("nav.study")} className="min-h-0 min-w-0 flex-1">
    <Study page={page} onPage={onPage} session={session} reload={reload} inert={inert} focus={focus} cronRevision={cronRevision} mutator={mutator} />
  </ChunkBoundary>;
}

function ConnectedTasksRail({ store, sessions, onClose, control, subsessions, openedSub, openSubRequest, onOpenSub, onScheduledNavigate, onReady }: {
  store: WebStore; sessions: WebSession[]; onClose: () => void;
  control: { ownerId: string | undefined; act: (task: { sessionId: string; taskId: string }, action: "stop" | "background") => Promise<boolean> };
  subsessions: { tasks: ReturnType<typeof useSubsessions>["tasks"]; revision: number; send?: (id: string, requestId: string, text: string) => Promise<ReturnType<typeof useSubsessions>["tasks"][number]>; done?: (id: string, report: number) => Promise<ReturnType<typeof useSubsessions>["tasks"][number]> };
  openedSub?: string; openSubRequest: number; onOpenSub: (id: string | undefined) => void; onScheduledNavigate: () => void;
  /** The rail's content is on screen (its chunk may arrive after the rail opened). */ onReady: () => void;
}) {
  const { t } = useTranslation();
  const tasks = useWebSelector(store, (s) => s.tasks);
  const cronRevision = useWebSelector(store, (s) => s.cronRevision);
  return <ChunkBoundary what={t("header.tasks")} className="flex min-h-0 flex-1 flex-col">
    <TasksRailContent tasks={tasks} sessions={sessions} onClose={onClose} control={control} subsessions={subsessions}
      openedSub={openedSub} openSubRequest={openSubRequest} onOpenSub={onOpenSub} cronRevision={cronRevision} onScheduledNavigate={onScheduledNavigate} onReady={onReady} />
  </ChunkBoundary>;
}

/**
 * The app shell: where you are (conversation, Home, the Study), which
 * conversation, and the layers over it — the phone drawer, the Tasks rail,
 * the conversation beside Home's room, the screen window. Only one modal
 * layer is open at a time; each hands focus back to its button on closing.
 */
export function App() {
  const store = useWebStore();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const connection = useWebSelector(store, (s) => s.connection);
  const revision = useWebSelector(store, (s) => s.revision);
  const subsessionRevision = useWebSelector(store, (s) => s.subsessionRevision);
  const runningTasks = useWebSelector(store, selectRunningTasks);

  const { t, i18n } = useTranslation();
  // Only an arrived bootstrap changes the configured locale; before that the one served on <html> stands.
  const bootstrapped = !!bootstrap;
  useEffect(() => {
    const update = configuredLocaleUpdate(bootstrap);
    if (update !== "keep") applyConfiguredLocale(update.locale);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only an arrival or a new locale matters, not every bootstrap refresh
  }, [bootstrapped, bootstrap?.locale]);
  const agent = agentNameOf(bootstrap?.agentName);
  const [study, setStudy, studyFocus] = useStudyRoute();
  const home = useHomeRoute() && !study;
  const shelfRoute = useShelfRoute();
  const shelf = !study && !home ? shelfRoute : null;
  const view: View = study ? "study" : home ? "home" : shelf ? "shelf" : "conversation";
  // The view switched to fades in (styles.css `view-fade`); not the one the page opened on.
  const [arriving, settleArrival] = useArrival(view);
  const onArrived = useCallback((event: AnimationEvent) => {
    if (event.animationName === "view-fade" && (event.target as Element).id === arriving) settleArrival();
  }, [arriving, settleArrival]);
  const sessions = useMemo(() => bootstrap?.sessions ?? [], [bootstrap?.sessions]);
  const ownerId = bootstrap?.ownerId ?? null;
  const [selected, setSelected] = useState("");
  const selectedId = selected || ownerId || sessions[0]?.id || "";
  const session = useMemo(() => sessions.find((s) => s.id === selectedId), [sessions, selectedId]);
  const history = useHistory(selectedId, revision);
  const [theme, setTheme] = useTheme();

  const overlay = useMediaQuery(OVERLAY_QUERY);
  const phone = useMediaQuery(PHONE_QUERY);
  const header = useRef<HTMLElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const rail = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const tasksButton = useRef<HTMLButtonElement>(null);
  const chatButton = useRef<HTMLButtonElement>(null);
  const screenButton = useRef<HTMLButtonElement>(null);

  // Phone width: the sidebar (navigation, conversation picker, context,
  // plan usage, theme) is a drawer behind a button at the top left, so the
  // chat has the whole screen. It is a modal layer like the Tasks overlay.
  const [menuOpen, setMenuOpen] = useState(false);
  const drawer = phone && menuOpen;
  const drawerMotion = useMountedFor(drawer);
  const closeMenu = useCallback((refocus = true) => { setMenuOpen(false); if (refocus) menuButton.current?.focus(); }, []);
  useModalLayer(drawer, sidebar, "button, a[href]", closeMenu);

  // The Tasks rail: pinned on wide screens (drag-to-resize), a modal layer
  // sliding over the chat on narrow ones. It stays mounted through its closing transition (see motion.ts).
  const [tasksOpen, setTasksOpen] = useStoredFlag("tomo-tasks-open");
  // On Home, pinned beside the room with too little width for both columns (BESIDE_ROOM_QUERY): the
  // conversation, when open, keeps the rail away. The rail stays open (remembered), shown again when
  // the conversation closes, the page widens, or the owner leaves Home.
  const [homeChatOpen, setHomeChatOpen] = useStoredFlag("tomo-home-chat-open");
  const besideRoom = useMediaQuery(BESIDE_ROOM_QUERY);
  const crowded = home && !overlay && !besideRoom;
  const railAway = crowded && homeChatOpen;
  const railOpen = tasksOpen && !railAway;
  const crowdedNow = useRef(crowded); crowdedNow.current = crowded;
  const railAwayNow = useRef(railAway); railAwayNow.current = railAway;
  const tasksOpenNow = useRef(tasksOpen); tasksOpenNow.current = tasksOpen;
  const homeChatOpenNow = useRef(homeChatOpen); homeChatOpenNow.current = homeChatOpen;
  // Follows the open flag, not what is on screen: kept away, the rail is still open and mounted, so
  // narrowing into the overlay layout (where nothing keeps it away) never remounts it.
  const railMotion = useMountedFor(tasksOpen);
  // Wide, the rail is a column that slides in from the window's edge and back out at its full width (a
  // negative right margin eased to 0 and back). The chat beside it gives up and takes back exactly what is on
  // screen each frame: never an empty column, no jump at the end (a fade in place left both), and the rail's
  // own text never re-wraps on the way. Instant under reduced motion (transitions are off). The way in starts
  // from @starting-style, not from a first closed render: a slow first render can merge that render with the
  // open one, and then nothing would move. Only once it has been toggled: open on page load, it is just there.
  // Kept away, it stays mounted (hidden): an open sub-session and its unsent draft are still there when it returns.
  const railMounted = railMotion.mounted;
  // Going away and coming back (a crowded Home's conversation takes its place) it slides too, while the
  // conversation slides the other way: hidden only once it is out.
  const railBack = useMountedFor(!railAway);
  // The conversation in the middle of Home (below): the rail leaves room for the room's side column too.
  const [chatMainStored, setChatMain] = useStoredFlag("tomo-home-chat-main");
  const roomBeside = home && homeChatOpen && chatMainStored;
  const railSize = useRailWidth({ enabled: !overlay && railMounted && railBack.mounted, sidebarRef: sidebar, reserve: roomBeside ? sideRoomWidth : undefined });
  const railWidth = railSize.width ?? 300;
  // Modal only once it is on screen (back from being away, it is unhidden a render later): its focus goes in then.
  const tasksModal = railOpen && overlay && railMounted && railBack.mounted;
  const closeTasks = useCallback(() => { setTasksOpen(false); tasksButton.current?.focus(); }, [setTasksOpen]);
  useModalLayer(tasksModal, rail, "[data-tasks-close]", closeTasks);
  // The modal layer moves focus in as it opens: to the rail itself when its chunk is not there yet, then to the button here.
  const tasksModalNow = useRef(tasksModal); tasksModalNow.current = tasksModal;
  const onRailReady = useCallback(() => {
    const focused = document.activeElement;
    if (tasksModalNow.current && (focused === rail.current || !rail.current?.contains(focused))) rail.current?.querySelector<HTMLElement>("[data-tasks-close]")?.focus();
  }, []);
  useEffect(() => { const timer = setTimeout(preload, PRELOAD_AFTER_MS); return () => clearTimeout(timer); }, []);
  const subsessionList = useSubsessions(subsessionRevision);
  // Activity cards read a task's live state by id from this store (activity-env.tsx), not through props.
  useEffect(() => { publishSubsessions(subsessionList.tasks, subsessionList.available); }, [subsessionList]);
  /** The sub-session open in the rail: here, so a card in the chat can open one ("Open task"). */
  const [openedSub, setOpenedSub] = useState<string>();
  const [openSubRequest, setOpenSubRequest] = useState(0);
  const ownerConversation = !!selectedId && selectedId === ownerId;
  const activityEnv = useMemo(() => ({ sessions, sessionId: selectedId, ownerConversation,
    openTask: (id: string) => { setOpenedSub(id); setOpenSubRequest((n) => n + 1); setMenuOpen(false); setTasksOpen(true);
      // Crowded on Home, the conversation the press came from goes away: focus lands on the Tasks button, not the document.
      if (crowdedNow.current && homeChatOpenNow.current) { setHomeChatOpen(false); requestAnimationFrame(() => tasksButton.current?.focus()); } } }),
    [sessions, selectedId, ownerConversation, setTasksOpen, setHomeChatOpen]);
  // A sub-session running now counts on the Tasks button like a running subagent.
  const running = runningTasks + activeSubsessions(subsessionList.tasks);
  // Those that ask the owner something: the button counts them first, so it says so while the rail is closed.
  const asking = askingSubsessions(subsessionList.tasks);
  // The owner writes to one of their sub-sessions from its chat in the rail, and marks what its report asked done (same gate as a message).
  const railSubsessions = useMemo(() => ({ tasks: subsessionList.tasks, revision: subsessionRevision,
    ...(bootstrap?.ownerId ? { send: async (id: string, requestId: string, text: string) => {
      if (!bootstrap) throw new Error("not ready");
      return (await messageSubsession(id, { requestId, text }, bootstrap, store.refreshBootstrap)).task;
    }, done: async (id: string, report: number) => {
      if (!bootstrap) throw new Error("not ready");
      return (await markSubsessionDone(id, { report }, bootstrap, store.refreshBootstrap)).task;
    } } : {}) }), [subsessionList.tasks, subsessionRevision, bootstrap, store.refreshBootstrap]);
  // Stop / move to background for an opened task of the owner conversation (same gate as a message).
  const taskControl = useMemo(() => ({ ownerId: ownerId ?? undefined, act: async (task: { sessionId: string; taskId: string }, action: "stop" | "background") => {
    if (!bootstrap) return false;
    return (await taskAction(task.sessionId, task.taskId, action, bootstrap, store.refreshBootstrap)).done;
  } }), [ownerId, bootstrap, store.refreshBootstrap]);

  // On Home the conversation (the same component, its stream and state) can open beside the room:
  // a pinned column on wide screens, a modal layer over the room on narrow ones.
  // Stays mounted through its closing transition while on Home (like the Tasks rail).
  const chatPanel = home && homeChatOpen;
  const chatMotion = useMountedFor(chatPanel);
  // Wide, a column beside the room that slides in and out like the Tasks rail (the room re-fits each frame).
  const chatPanelMounted = home && chatMotion.mounted;
  const chatModal = chatPanel && overlay;
  const closeChat = useCallback(() => { setHomeChatOpen(false); chatButton.current?.focus(); }, [setHomeChatOpen]);
  const modal = tasksModal || drawer || chatModal;
  // Wide, the owner can put the conversation in the middle and the room in a side column on the right
  // (remembered). Narrow there is no room for both side by side (the conversation is a sheet over the room):
  // no swap there, and the choice waits, kept, for a wider window. The room stays a side column while the
  // conversation fades out, then takes the page back.
  const chatMain = chatPanelMounted && !overlay && chatMainStored;
  const prepareSwap = useSwapGlide(chatMain, chatPanelMounted && !overlay);
  const toggleChatMain = useCallback(() => { prepareSwap(); setChatMain((main) => !main); }, [prepareSwap, setChatMain]);

  // A dot on the button while the conversation is out of sight on Home and a reply has come since it was last on screen.
  const lastMessage = history.history.messages.at(-1);
  const [seenMessage, setSeenMessage] = useState<string>();
  const chatInSight = (!study && !home && !shelf) || chatPanel;
  useEffect(() => { if (chatInSight || seenMessage === undefined) setSeenMessage(lastMessage?.id ?? ""); }, [chatInSight, lastMessage?.id, seenMessage]);
  const chatUnread = home && !chatPanel && !!lastMessage && seenMessage !== undefined && lastMessage.id !== seenMessage && lastMessage.role === "assistant";

  // The screen is the owner's: offered only with the owner conversation selected.
  const [screenOpen, setScreenOpen] = useState(false);
  const screenAllowed = !!bootstrap?.capabilities?.screen && session?.kind !== "group";
  const screen = screenOpen && screenAllowed;
  const screenMotion = useMountedFor(screen, 180);
  const closeScreen = useCallback(() => { setScreenOpen(false); screenButton.current?.focus(); }, []);

  // Back from another app (or the back/forward cache): iOS Safari can hand
  // back a stale frame, the document nudged under its status bar (where
  // Safari blurs and dims whatever sits there) and a dimmed backdrop left
  // over the page. Drop the modal layers, put the document back at the top
  // and have the header repainted.
  const overlayNow = useRef(overlay); overlayNow.current = overlay;
  useEffect(() => onResume(() => {
    setMenuOpen(false);
    if (overlayNow.current) { setTasksOpen(false); setHomeChatOpen(false); }
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    repaint(header.current);
  }), [setTasksOpen, setHomeChatOpen]);
  // The on-screen keyboard shrinks the app, not scrolls the page (keyboard-viewport.ts).
  useEffect(() => trackKeyboardViewport(), []);
  // The tab says where you are: a Study page or a group being read.
  useEffect(() => {
    document.title = study ? t("title.study", { page: studyLabel(study) }) : home ? t("title.home") : shelf ? (shelf.name || shelf.folder ? t("title.shelfItem", { title: shelf.name ?? shelf.folder ?? "" }) : t("title.shelf")) : session?.kind === "group" ? t("title.group", { title: session.title }) : t("title.app");
  }, [study, home, shelf?.name, shelf?.folder, shelf, session?.kind, session?.title, t, i18n.language]);

  // Quick-jump command palette (`⌘K` / `Ctrl+K`), CSP-safe portal over the app (chunk loaded on first open).
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandMounted, setCommandMounted] = useState(false);
  // Never over another modal layer (drawer, Tasks overlay, image view, confirmation): each traps Tab and closes on Escape itself.
  const modalNow = useRef(modal); modalNow.current = modal;
  const openCommand = useCallback(() => {
    if (!modalNow.current && !document.querySelector('[role="alertdialog"], [aria-modal="true"]:not([data-slot="command-dialog"])')) {
      setCommandMounted(true);
      setCommandOpen(true);
    }
  }, []);
  const commandNow = useRef(commandOpen); commandNow.current = commandOpen;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (commandNow.current) setCommandOpen(false); else openCommand();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openCommand]);

  const studyNow = useRef(study); studyNow.current = study;
  const navigate = useCallback((target: View) => {
    if (target === "home") window.location.hash = "home";
    else if (target === "shelf") window.location.hash = "shelf";
    else setStudy(target === "conversation" ? null : studyNow.current ?? "todos");
  }, [setStudy]);
  const onStudyPage = useCallback((page: StudyPage) => setStudy(page), [setStudy]);
  const onScheduledNavigate = useCallback(() => { if (overlayNow.current) setTasksOpen(false); }, [setTasksOpen]);

  const toggleMenu = useCallback(() => { setTasksOpen(false); setHomeChatOpen(false); setMenuOpen((open) => !open); }, [setTasksOpen, setHomeChatOpen]);
  const toggleChat = useCallback(() => { setMenuOpen(false); if (overlayNow.current) setTasksOpen(false); setHomeChatOpen((open) => !open); }, [setTasksOpen, setHomeChatOpen]);
  // Crowded on Home, the rail shown is the one opened last: opening it puts the conversation away, and
  // pressing it while the conversation keeps it away brings it back rather than closing it unseen.
  const toggleTasks = useCallback(() => {
    setMenuOpen(false);
    if (overlayNow.current) setHomeChatOpen(false);
    // Crowded and not on screen (closed, or open but kept away): show it, putting the conversation away.
    if (crowdedNow.current && (!tasksOpenNow.current || railAwayNow.current)) { setHomeChatOpen(false); setTasksOpen(true); return; }
    setTasksOpen((open) => !open);
  }, [setHomeChatOpen, setTasksOpen]);
  const toggleScreen = useCallback(() => { if (screen) closeScreen(); else setScreenOpen(true); }, [screen, closeScreen]);

  const menuToggle = useMemo(() => ({ ref: menuButton, pressed: drawer, onToggle: toggleMenu }), [drawer, toggleMenu]);
  const chatToggle = useMemo(() => home ? { ref: chatButton, pressed: chatPanel, unread: chatUnread, onToggle: toggleChat } : undefined, [home, chatPanel, chatUnread, toggleChat]);
  const tasksToggle = useMemo(() => ({ ref: tasksButton, pressed: railOpen, running, asking, onToggle: toggleTasks }), [railOpen, running, asking, toggleTasks]);
  const screenToggle = useMemo(() => screenAllowed ? { ref: screenButton, pressed: screen, onToggle: toggleScreen } : undefined, [screenAllowed, screen, toggleScreen]);
  const chatPanelProp = useMemo(() => chatPanelMounted ? { open: chatPanel, modal: chatModal, shown: chatMotion.shown, slide: chatMotion.toggled, onClose: closeChat,
    ...(overlay ? {} : { swap: { main: chatMain, onToggle: toggleChatMain } }) } : undefined,
  [chatPanelMounted, chatPanel, chatModal, chatMotion.shown, chatMotion.toggled, closeChat, overlay, chatMain, toggleChatMain]);

  // With the conversation in the middle of Home, "skip to content" goes to it, the main column.
  const skipTarget = study ? "study" : home && !chatMain ? "home" : shelf ? "shelf" : "conversation";
  return <TooltipProvider delayDuration={350} skipDelayDuration={200}><AgentNameContext.Provider value={agent}><div data-app-shell className="flex h-[var(--app-height,100dvh)] [transform:var(--app-shift,none)] flex-col">
    <a className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-card focus:p-3" href={`#${skipTarget}`} onClick={(e) => { e.preventDefault(); document.getElementById(skipTarget)?.focus(); }}>{study ? t("skip.to", { target: studyLabel(study) }) : home && !chatMain ? t("skip.home") : shelf ? t("skip.shelf") : t("skip.conversation")}</a>
    <AppHeader headerRef={header} connection={connection}
      title={study ? t("nav.study") : home ? t("nav.home") : shelf ? t("nav.shelf") : session?.kind === "group" ? session.title : t("nav.conversation")}
      menu={menuToggle} chat={chatToggle} tasks={tasksToggle} screen={screenToggle} onCommand={openCommand}
      permissions={!study && !home && !shelf && session?.kind === "group" ? `#study/groups/${session.id}` : undefined} />
    <div data-arrive={arriving} onAnimationEnd={arriving ? onArrived : undefined} className="flex min-h-0 flex-1 min-overlay:overflow-hidden">
      {phone && drawerMotion.mounted && <div aria-hidden="true" data-slot="scrim" onClick={() => closeMenu()} data-state={drawerMotion.shown ? "open" : "closed"}
        className="fixed inset-0 top-(--app-header) z-20 bg-[#1a1612]/25 backdrop-blur-[2px] transition-opacity dark:bg-black/45 duration-[220ms] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0" />}
      <Sidebar sidebarRef={sidebar} view={view} onNavigate={navigate} drawer={drawer} drawerShown={drawer && drawerMotion.shown} drawerMounted={drawerMotion.mounted} phone={phone} inert={tasksModal || chatModal}
        sessions={sessions} ownerId={ownerId} session={session} onSelect={setSelected} closeDrawer={closeMenu} theme={theme} onTheme={setTheme} store={store} />
      {study && <ConnectedStudy store={store} page={study} onPage={onStudyPage} session={session} reload={revision} inert={modal} focus={studyFocus} bootstrap={bootstrap} live={connection === "live"} />}
      {home && <ConnectedHome store={store} bootstrap={bootstrap} inert={modal} side={chatMain} />}
      {shelf && <ChunkBoundary what={t("nav.shelf")} className="min-h-0 min-w-0 flex-1"><ShelfPage folder={shelf.folder} name={shelf.name} inert={modal} /></ChunkBoundary>}
      {home && overlay && chatMotion.mounted && <div aria-hidden="true" data-slot="scrim" data-testid="chat-scrim" onClick={closeChat} data-state={chatMotion.shown ? "open" : "closed"}
        className={`${scrim} transition-opacity duration-[220ms] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0`} />}
      <ActivityEnvProvider value={activityEnv}>
      <Conversation store={store} agent={agent} session={session} sessionId={selectedId} ownerConversation={ownerConversation}
        history={history} hidden={!!study || !!shelf || (home && !chatPanelMounted)} inert={tasksModal || drawer || (chatPanelMounted && !chatPanel)}
        panel={chatPanelProp} />
      </ActivityEnvProvider>
      {/* Wide screens: the rail takes its full width at once (the chat reflows
          once, not every frame) and only its content slides and fades in; on
          closing it goes at once, for the same one reflow. Narrow ones: it
          slides over the chat, with a dimmed backdrop, and stays mounted for
          the closing transition. */}
      {railMotion.mounted && overlay && <div aria-hidden="true" data-slot="scrim" onClick={closeTasks} data-state={railMotion.shown ? "open" : "closed"}
        className={`${scrim} transition-opacity duration-[220ms] data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0`} />}
      {railMounted && <aside ref={rail} id="tasks-rail" aria-label={t("header.tasks")} data-state={railMotion.shown && railBack.shown ? "open" : "closed"} data-slide={railMotion.toggled || railBack.toggled || undefined} inert={!railOpen || undefined} hidden={!railBack.mounted || undefined} {...(tasksModal ? { role: "dialog", "aria-modal": true, tabIndex: -1 } : {})}
        style={overlay ? undefined : { width: railWidth, "--rail-w": `${railWidth}px` } as CSSProperties}
        className="group/rail relative order-2 outline-none flex min-h-0 w-[300px] shrink-0 flex-col overflow-hidden border-l px-3.5 pt-3 pb-4 min-overlay:transition-[margin-right] min-overlay:duration-(--motion-move) min-overlay:ease-(--ease-soft) min-overlay:data-[slide]:starting:-mr-(--rail-w) min-overlay:data-[state=closed]:-mr-(--rail-w) max-overlay:fixed max-overlay:top-(--app-header) max-overlay:right-0 max-overlay:bottom-0 max-overlay:z-30 max-overlay:w-[min(340px,88vw)] max-overlay:bg-background max-overlay:px-3 max-overlay:pt-3 max-overlay:shadow-2xl max-overlay:transition-transform max-overlay:duration-[220ms] max-overlay:data-[state=closed]:translate-x-full max-phone:pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="flex min-h-0 min-w-[246px] flex-1 flex-col">
          <ConnectedTasksRail store={store} sessions={sessions} onClose={closeTasks} control={taskControl} subsessions={railSubsessions}
            openedSub={openedSub} openSubRequest={openSubRequest} onOpenSub={setOpenedSub} onScheduledNavigate={onScheduledNavigate} onReady={onRailReady} />
        </div>
        {railSize.separator && <div {...railSize.separator}
          className="group/handle absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize touch-none outline-none">
          <span className="absolute inset-y-0 left-0 w-px transition-colors group-hover/handle:bg-primary/50 group-focus-visible/handle:bg-primary" />
          <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-0 h-7 w-[3px] -translate-x-px -translate-y-1/2 rounded-full bg-primary/70 opacity-0 transition-opacity group-hover/handle:opacity-100 group-focus-visible/handle:opacity-100" /></div>}</aside>}
      {/* While dragging only this guide moves (a transform); the rail and the chat resize once, on release. */}
      {railSize.separator && <div ref={railSize.guide} hidden aria-hidden="true" className="pointer-events-none fixed inset-y-0 left-0 z-40 w-0.5 bg-primary/70" />}
    </div>
    {screenMotion.mounted && <ChunkBoundary what={t("chunk.screen")} className="fixed right-4 bottom-4 z-40 rounded-xl border bg-card shadow-md"><ScreenWindow bootstrap={bootstrap} refresh={store.refreshBootstrap} live={connection === "live"} compact={phone} shown={screenMotion.shown} onClose={closeScreen} /></ChunkBoundary>}
    {commandMounted && <ChunkBoundary what={t("command.trigger")} className={commandOpen ? "fixed right-4 bottom-4 z-40 rounded-xl border bg-card shadow-md" : "hidden"}>
      <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} view={view} study={study} sessions={sessions} ownerId={ownerId} selectedSessionId={selectedId} theme={theme}
        onNavigate={navigate} onStudyPage={onStudyPage} onSelectSession={setSelected} onTheme={setTheme} onToggleTasks={toggleTasks} />
    </ChunkBoundary>}
  </div></AgentNameContext.Provider></TooltipProvider>;
}

// The entrance plays from the first render (intro.ts).
startIntro();
// Focus rings and focus-opened tooltips follow the keyboard, not a click or a tap (input-modality.ts).
trackInputModality();
createRoot(document.getElementById("root")!).render(<MotionProvider><App /></MotionProvider>);
