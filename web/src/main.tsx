import { useCallback, useEffect, useMemo, useRef, useState, type AnimationEvent, type CSSProperties, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import type { WebSession } from "../../src/web/protocol.js";
import { TooltipProvider } from "@/components/ui/tooltip";
import { answerDecision, markSubsessionDone, messageSubsession, taskAction, type WebBootstrap } from "./api.js";
import { activeSubsessions, askingSubsessions, useSubsessions } from "./subsessions.js";
import { useWebSelector, useWebStore, type WebState, type WebStore } from "./use-web.js";
import { onResume, repaint } from "./resume.js";
import { trackKeyboardViewport } from "./keyboard-viewport.js";
import { trackInputModality } from "./input-modality.js";
import { ActivityEnvProvider, publishSubsessions } from "./activity-env.js";
import { ToolPictureViewer } from "./tool-pictures.js";
import { useArrival, useMountedFor } from "./motion.js";
import { startIntro } from "./intro.js";
import { MotionProvider } from "./motion-provider.js";
import { runningCount } from "./tasks.js";
import type { ChooseOption } from "./question.js";
import { studyLabel, useStudyRoute, type StudyPage } from "./study-data.js";
import { applyConfiguredLocale, configuredLocaleUpdate, useTranslation } from "./i18n/index.js";
import { useHomeRoute } from "./home/route.js";
import { sideRoomWidth, useSwapGlide } from "./home/swap-glide.js";
import { useShelfRoute } from "./shelf/route.js";
import "./styles.css";
import { useRailWidth } from "./rail-width.js";
import { AgentNameContext, agentNameOf } from "./agent-name.js";
import { chunk, serverBuild } from "./chunk.js";
import { lazyView } from "./lazy-view.js";
import { ChunkBoundary } from "./chunk-boundary.js";
import { AppHeader, type View } from "./app-header.js";
import { Sidebar } from "./sidebar.js";
import { askAbout, focusShelfRow, type ShelfAsk, type TodoAsk } from "./ask.js";
import { Conversation } from "./conversation.js";
import { useHistory } from "./use-history.js";
import { BESIDE_ROOM_QUERY, OVERLAY_QUERY, PHONE_QUERY, useMediaQuery, useModalLayer, useStoredFlag } from "./layers.js";
import { useTheme } from "./theme.js";
import { useOpenTakeover } from "./takeover-open.js";
import { keepDroppedFilesFromBrowser } from "./uploads.js";

// Secondary views stay off the chat's first paint: their own chunks, through chunk() (web/AGENTS.md).
const loadStudy = chunk(() => import("./study.js"));
const loadShelf = chunk(() => import("./shelf/shelf-page.js"));
const loadScreen = chunk(() => import("./screen.js"));
const loadHome = chunk(() => import("./home/home-page.js"));
const loadTasks = chunk(() => Promise.all([import("./tasks-panel.js"), import("./scheduled-section.js")]));
const loadCommand = chunk(() => import("./command-palette.js"));
const Study = lazyView(loadStudy, (m) => m.Study);
const ShelfPage = lazyView(loadShelf, (m) => m.ShelfPage);
const ScreenWindow = lazyView(loadScreen, (m) => m.ScreenWindow);
const loadTakeover = chunk(() => import("./takeover-viewer.js"));
const TakeoverViewer = lazyView(loadTakeover, (m) => m.TakeoverViewer);
const PRELOAD_AFTER_MS = 1_500;
function canPreload() {
  const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !document.hidden && !network?.saveData && !["slow-2g", "2g", "3g"].includes(network?.effectiveType ?? "");
}

// WebKit remembers a failed module for the page's life. Probe before speculative imports.
async function preload(...loads: { loaded(): unknown; once(): Promise<unknown> }[]) {
  const pending = loads.filter((load) => !load.loaded());
  if (pending.length && canPreload() && await serverBuild() === "same" && canPreload()) {
    for (const load of pending) if (!load.loaded()) void load.once().catch(() => {});
  }
}
function anticipate(target: View) {
  if (target !== "conversation") void preload({ home: loadHome, shelf: loadShelf, study: loadStudy }[target]);
}

const HomePage = lazyView(loadHome, (m) => m.HomePage);
const TasksRailContent = lazyView(loadTasks, ([{ TasksPanel }, { ScheduledSection }]) =>
  function TasksRailContent({ cronRevision, onScheduledNavigate, onReady, ...props }: Omit<Parameters<typeof TasksPanel>[0], "footer"> & { cronRevision: number; onScheduledNavigate: () => void; onReady: () => void }) {
    useEffect(() => { onReady(); }, [onReady]);
    const footer = useMemo(() => <ScheduledSection revision={cronRevision} onNavigate={onScheduledNavigate} />, [cronRevision, onScheduledNavigate]);
    return <TasksPanel {...props} footer={footer} />;
  });
const CommandPalette = lazyView(loadCommand, (m) => m.CommandPalette);

const scrim = "fixed inset-0 top-(--app-header) z-20 bg-[#1a1612]/25 backdrop-blur-[2px] dark:bg-black/45";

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

function ConnectedStudy({ store, page, onPage, session, reload, inert, focus, bootstrap, live, onAskTodo }: {
  store: WebStore; page: StudyPage; onPage: (page: StudyPage) => void; session?: WebSession;
  reload: number; inert: boolean; focus: ReturnType<typeof useStudyRoute>[2]; bootstrap?: WebBootstrap; live: boolean; onAskTodo?: (ask: TodoAsk) => void;
}) {
  const { t } = useTranslation();
  const cronRevision = useWebSelector(store, (s) => s.cronRevision);
  const settingsRevision = useWebSelector(store, (s) => s.settingsRevision);
  const mutator = useMemo(() => ({ bootstrap, refresh: store.refreshBootstrap, live }), [bootstrap, store.refreshBootstrap, live]);
  const projects = useMemo(() => (bootstrap?.sessions ?? []).filter((s) => s.kind === "space" && s.project), [bootstrap?.sessions]);
  return <ChunkBoundary what={t("nav.study")} className="min-h-0 min-w-0 flex-1">
    <Study page={page} onPage={onPage} session={session} projects={projects} reload={page === "config" ? reload + settingsRevision : reload} inert={inert} focus={focus} cronRevision={cronRevision} mutator={mutator} onAskTodo={onAskTodo} />
  </ChunkBoundary>;
}

function ConnectedTasksRail({ store, sessions, onClose, control, subsessions, openedSub, openSubRequest, onOpenSub, onShowAmbient, onScheduledNavigate, onReady }: {
  store: WebStore; sessions: WebSession[]; onClose: () => void;
  control: { ownerId: string | undefined; act: (task: { sessionId: string; taskId: string }, action: "stop" | "background") => Promise<boolean> };
  subsessions: { tasks: ReturnType<typeof useSubsessions>["tasks"]; revision: number; send?: (id: string, requestId: string, text: string) => Promise<ReturnType<typeof useSubsessions>["tasks"][number]>; done?: (id: string, report: number) => Promise<ReturnType<typeof useSubsessions>["tasks"][number]> };
  openedSub?: string; openSubRequest: number; onOpenSub: (id: string | undefined) => void; onShowAmbient: (shown: boolean) => void; onScheduledNavigate: () => void;
  /** The rail's content is on screen (its chunk may arrive after the rail opened). */ onReady: () => void;
}) {
  const { t } = useTranslation();
  const tasks = useWebSelector(store, (s) => s.tasks);
  const cronRevision = useWebSelector(store, (s) => s.cronRevision);
  const decisions = useWebSelector(store, (s) => s.decisions);
  const choose = useCallback<ChooseOption>(async (decision, option) => {
    const { bootstrap } = store.getState();
    if (!bootstrap) throw new Error("not connected");
    store.applyDecision(await answerDecision(decision.id, option, "task", bootstrap, () => store.refreshBootstrap()));
  }, [store]);
  const shown = useMemo(() => ({ ...subsessions, decisions, choose }), [subsessions, decisions, choose]);
  return <ChunkBoundary what={t("header.tasks")} className="flex min-h-0 flex-1 flex-col">
    <TasksRailContent tasks={tasks} sessions={sessions} onClose={onClose} control={control} subsessions={shown}
      openedSub={openedSub} openSubRequest={openSubRequest} onOpenSub={onOpenSub} onShowAmbient={onShowAmbient} cronRevision={cronRevision} onScheduledNavigate={onScheduledNavigate} onReady={onReady} />
  </ChunkBoundary>;
}

/** The app shell. Only one modal layer is open at a time; each hands focus back to its button on closing. */
export function App() {
  const store = useWebStore();
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  const connection = useWebSelector(store, (s) => s.connection);
  const revision = useWebSelector(store, (s) => s.revision);
  const catchUp = useWebSelector(store, (s) => s.catchUp);
  const subsessionRevision = useWebSelector(store, (s) => s.subsessionRevision);
  const [watchersShown, setWatchersShown] = useState(false);
  const runningTasks = useWebSelector(store, useCallback((s: WebState) => runningCount(s.tasks, watchersShown), [watchersShown]));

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
  const [arriving, settleArrival] = useArrival(view);
  const onArrived = useCallback((event: AnimationEvent) => {
    if (event.animationName === "view-fade" && (event.target as Element).id === arriving) settleArrival();
  }, [arriving, settleArrival]);
  const sessions = useMemo(() => bootstrap?.sessions ?? [], [bootstrap?.sessions]);
  const ownerId = bootstrap?.ownerId ?? null;
  const [selected, setSelected] = useState("");
  const selectedId = selected || ownerId || sessions[0]?.id || "";
  const session = useMemo(() => sessions.find((s) => s.id === selectedId), [sessions, selectedId]);
  // The conversation shown is gone from the catalog (a space deleted, here or elsewhere): the owner's again. Not one
  // the catalog does not list yet (just made), nor while the spaces cannot be read.
  const listed = useRef("");
  useEffect(() => {
    if (session) listed.current = session.id;
    else if (selected && listed.current === selected && !bootstrap?.spacesUnreadable) setSelected("");
  }, [session, selected, bootstrap?.spacesUnreadable]);
  const history = useHistory(selectedId, revision, catchUp);
  const [theme, setTheme] = useTheme();

  const overlay = useMediaQuery(OVERLAY_QUERY);
  const phone = useMediaQuery(PHONE_QUERY);
  const coarse = useMediaQuery("(pointer: coarse)");
  const takeoverOpen = useOpenTakeover();
  const takeovers = useWebSelector(store, (s) => s.takeovers);
  const header = useRef<HTMLElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const rail = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const tasksButton = useRef<HTMLButtonElement>(null);
  const chatButton = useRef<HTMLButtonElement>(null);
  const screenButton = useRef<HTMLButtonElement>(null);

  // Phone width: the sidebar is a modal drawer.
  const [menuOpen, setMenuOpen] = useState(false);
  const drawer = phone && menuOpen;
  const drawerMotion = useMountedFor(drawer);
  const closeMenu = useCallback((refocus = true) => { setMenuOpen(false); if (refocus) menuButton.current?.focus(); }, []);
  useModalLayer(drawer, sidebar, "button, a[href]", closeMenu);

  // Pinned on wide screens, a modal layer on narrow ones; mounted through its closing transition.
  const [tasksOpen, setTasksOpen] = useStoredFlag("tomo-tasks-open");
  // Home and the Shelf open the conversation beside them, each remembering its own choice.
  // Without width for both columns (BESIDE_ROOM_QUERY) the open conversation keeps the rail away;
  // the rail stays open and comes back when that ends.
  const beside = home || !!shelf;
  const [homeChatOpen, setHomeChatOpen] = useStoredFlag("tomo-home-chat-open");
  const [shelfChatOpen, setShelfChatOpen] = useStoredFlag("tomo-shelf-chat-open");
  const pageChatOpen = home ? homeChatOpen : !!shelf && shelfChatOpen;
  const homeNow = useRef(home); homeNow.current = home;
  const setPageChatOpen = useCallback((open: SetStateAction<boolean>) => (homeNow.current ? setHomeChatOpen : setShelfChatOpen)(open), [setHomeChatOpen, setShelfChatOpen]);
  const closeChats = useCallback(() => { setHomeChatOpen(false); setShelfChatOpen(false); }, [setHomeChatOpen, setShelfChatOpen]);
  const besideRoom = useMediaQuery(BESIDE_ROOM_QUERY);
  const crowded = beside && !overlay && !besideRoom;
  const railAway = crowded && pageChatOpen;
  const railOpen = tasksOpen && !railAway;
  const crowdedNow = useRef(crowded); crowdedNow.current = crowded;
  const railAwayNow = useRef(railAway); railAwayNow.current = railAway;
  const tasksOpenNow = useRef(tasksOpen); tasksOpenNow.current = tasksOpen;
  const pageChatOpenNow = useRef(pageChatOpen); pageChatOpenNow.current = pageChatOpen;
  // Follows the open flag, not what is on screen: kept away, the rail is still open and mounted, so
  // narrowing into the overlay layout (where nothing keeps it away) never remounts it.
  const railMotion = useMountedFor(tasksOpen);
  // Wide, the rail slides in by a negative right margin eased to 0, so the chat beside it gives up exactly
  // what is on screen and the rail's text never re-wraps. The way in starts from @starting-style, not a
  // closed first render: a slow first render can merge with the open one and nothing would move. Kept
  // away, it stays mounted (hidden) so an open sub-session's unsent draft survives.
  const railMounted = railMotion.mounted;
  // Kept away by a crowded Home it slides too, hidden only once it is out.
  const railBack = useMountedFor(!railAway);
  // The conversation in the middle (below): the rail leaves room for the page's side column too.
  const [homeChatMain, setHomeChatMain] = useStoredFlag("tomo-home-chat-main");
  const [shelfChatMain, setShelfChatMain] = useStoredFlag("tomo-shelf-chat-main");
  const chatMainStored = home ? homeChatMain : shelfChatMain;
  const roomBeside = beside && pageChatOpen && chatMainStored;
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
  useEffect(() => { const timer = setTimeout(() => void preload(loadTasks, loadCommand), PRELOAD_AFTER_MS); return () => clearTimeout(timer); }, []);
  const subsessionList = useSubsessions(subsessionRevision);
  // Activity cards read a task's live state by id from this store (activity-env.tsx), not through props.
  useEffect(() => { publishSubsessions(subsessionList.tasks, subsessionList.available); }, [subsessionList]);
  /** Here, so a card in the chat can open one. */
  const [openedSub, setOpenedSub] = useState<string>();
  const [openSubRequest, setOpenSubRequest] = useState(0);
  const ownerConversation = !!selectedId && selectedId === ownerId;
  const activityEnv = useMemo(() => ({ sessions, sessionId: selectedId, ownerConversation,
    openTask: (id: string) => { setOpenedSub(id); setOpenSubRequest((n) => n + 1); setMenuOpen(false); setTasksOpen(true);
      // Crowded on Home, the conversation the press came from goes away: focus lands on the Tasks button, not the document.
      if (crowdedNow.current && pageChatOpenNow.current) { setPageChatOpen(false); requestAnimationFrame(() => tasksButton.current?.focus()); } } }),
    [sessions, selectedId, ownerConversation, setTasksOpen, setPageChatOpen]);
  const running = runningTasks + activeSubsessions(subsessionList.tasks);
  const asking = askingSubsessions(subsessionList.tasks);
  // Same gate as a message.
  const railSubsessions = useMemo(() => ({ tasks: subsessionList.tasks, revision: subsessionRevision,
    ...(bootstrap?.ownerId ? { send: async (id: string, requestId: string, text: string) => {
      if (!bootstrap) throw new Error("not ready");
      return (await messageSubsession(id, { requestId, text }, bootstrap, store.refreshBootstrap)).task;
    }, done: async (id: string, report: number) => {
      if (!bootstrap) throw new Error("not ready");
      return (await markSubsessionDone(id, { report }, bootstrap, store.refreshBootstrap)).task;
    } } : {}) }), [subsessionList.tasks, subsessionRevision, bootstrap, store.refreshBootstrap]);
  // Same gate as a message.
  const taskControl = useMemo(() => ({ ownerId: ownerId ?? undefined, act: async (task: { sessionId: string; taskId: string }, action: "stop" | "background") => {
    if (!bootstrap) return false;
    return (await taskAction(task.sessionId, task.taskId, action, bootstrap, store.refreshBootstrap)).done;
  } }), [ownerId, bootstrap, store.refreshBootstrap]);

  // On Home and the Shelf the conversation opens beside the page (wide) or over it (narrow), mounted through its closing.
  const chatPanel = beside && pageChatOpen;
  const chatMotion = useMountedFor(chatPanel);
  const chatPanelMounted = beside && chatMotion.mounted;
  const chatModal = chatPanel && overlay;
  // Opened by "Chat about this": closing it gives focus back to the file asked about, while its row is there.
  const askedFrom = useRef<string | null>(null);
  const closeChat = useCallback(() => {
    setPageChatOpen(false);
    const path = askedFrom.current;
    askedFrom.current = null;
    if (!path) { chatButton.current?.focus(); return; }
    // A frame on: a drawer's Shelf is inert until it has closed.
    requestAnimationFrame(() => { if (!focusShelfRow(path)) chatButton.current?.focus(); });
  }, [setPageChatOpen]);
  const modal = tasksModal || drawer || chatModal;
  // Wide only, the owner can swap the conversation into the middle (remembered); narrow, the choice waits.
  const chatMain = chatPanelMounted && !overlay && chatMainStored;
  const prepareSwap = useSwapGlide(chatMain, chatPanelMounted && !overlay);
  const toggleChatMain = useCallback(() => { prepareSwap(); (homeNow.current ? setHomeChatMain : setShelfChatMain)((main) => !main); }, [prepareSwap, setHomeChatMain, setShelfChatMain]);

  // A dot on the button while the conversation is out of sight beside Home or the Shelf and a reply has come since it was last on screen.
  const lastMessage = history.history.messages.at(-1);
  const [seenMessage, setSeenMessage] = useState<string>();
  const chatInSight = (!study && !beside) || chatPanel;
  // Switched to another conversation, what its first read brings is not news, even if the panel closed before it came.
  const readFor = useRef(selectedId);
  const historyRead = history.status !== "loading";
  useEffect(() => {
    const switched = !!readFor.current && readFor.current !== selectedId;
    if (chatInSight || switched || seenMessage === undefined) setSeenMessage(lastMessage?.id ?? "");
    if (!switched || historyRead) readFor.current = selectedId;
  }, [chatInSight, lastMessage?.id, seenMessage, selectedId, historyRead]);
  const chatUnread = beside && !chatPanel && !!lastMessage && seenMessage !== undefined && lastMessage.id !== seenMessage && lastMessage.role === "assistant";

  // The screen is the owner's: offered only with the owner conversation selected.
  const [screenOpen, setScreenOpen] = useState(false);
  const screenAllowed = !!bootstrap?.capabilities?.screen && session?.kind !== "group";
  const screen = screenOpen && screenAllowed;
  const shelfMutator = useMemo(() => ({ bootstrap, refresh: store.refreshBootstrap }), [bootstrap, store.refreshBootstrap]);
  const screenMotion = useMountedFor(screen, 180);
  const closeScreen = useCallback(() => { setScreenOpen(false); screenButton.current?.focus(); }, []);

  // Back from another app or the bfcache, iOS Safari can hand back a stale frame: the document nudged
  // under its status bar and a dimmed backdrop left over. Drop modal layers, rescroll, repaint the header.
  const overlayNow = useRef(overlay); overlayNow.current = overlay;
  useEffect(() => onResume(() => {
    setMenuOpen(false);
    if (overlayNow.current) { setTasksOpen(false); closeChats(); }
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
    repaint(header.current);
  }), [setTasksOpen, closeChats]);
  // The on-screen keyboard shrinks the app, not scrolls the page (keyboard-viewport.ts).
  useEffect(() => trackKeyboardViewport(), []);
  useEffect(() => {
    document.title = study ? t("title.study", { page: studyLabel(study) }) : home ? t("title.home") : shelf ? (shelf.name || shelf.folder ? t("title.shelfItem", { title: shelf.name ?? shelf.folder ?? "" }) : t("title.shelf")) : session?.kind === "group" ? t("title.group", { title: session.title }) : session?.kind === "space" ? t("title.space", { title: session.title }) : t("title.app");
  }, [study, home, shelf?.name, shelf?.folder, shelf, session?.kind, session?.title, t, i18n.language]);

  const [commandOpen, setCommandOpen] = useState(false);
  const [commandMounted, setCommandMounted] = useState(false);
  // Never over another modal layer: each traps Tab and closes on Escape itself.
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
  const openSession = useCallback((id: string) => { setSelected(id); navigate("conversation"); }, [setSelected, navigate]);
  // "Conversation" is a place of its own beside the spaces: from a space (or one just deleted) it leads to the owner's.
  const inSpace = !session || session.kind === "space";
  const openPlace = useCallback((target: View) => { if (target === "conversation" && inSpace && ownerId) openSession(ownerId); else navigate(target); }, [inSpace, ownerId, openSession, navigate]);
  const onStudyPage = useCallback((page: StudyPage) => setStudy(page), [setStudy]);
  // "Chat about this" on the Shelf: the owner's conversation in the panel beside it (over it, narrow), its composer holding the file.
  const askShelf = useCallback((ask: ShelfAsk) => {
    if (ownerId) setSelected(ownerId);
    askedFrom.current = ask.path;
    askAbout(ask);
    setMenuOpen(false);
    if (overlayNow.current) setTasksOpen(false);
    setShelfChatOpen(true);
  }, [ownerId, setSelected, setTasksOpen, setShelfChatOpen]);
  // "Chat about this" on a todo: the Study gives way to the owner's conversation, its composer holding the todo.
  const askTodo = useCallback((ask: TodoAsk) => {
    if (!ownerId) return;
    askAbout(ask);
    if (overlayNow.current) setTasksOpen(false);
    openSession(ownerId);
  }, [ownerId, openSession, setTasksOpen]);
  const onScheduledNavigate = useCallback(() => { if (overlayNow.current) setTasksOpen(false); }, [setTasksOpen]);

  const toggleMenu = useCallback(() => { setTasksOpen(false); closeChats(); setMenuOpen((open) => !open); }, [setTasksOpen, closeChats]);
  const toggleChat = useCallback(() => { askedFrom.current = null; setMenuOpen(false); if (overlayNow.current) setTasksOpen(false); setPageChatOpen((open) => !open); }, [setTasksOpen, setPageChatOpen]);
  // Crowded beside Home or the Shelf, whichever opened last shows: pressing Tasks while the rail is kept away brings it back, not closes it unseen.
  const toggleTasks = useCallback(() => {
    setMenuOpen(false);
    if (overlayNow.current) setPageChatOpen(false);
    if (crowdedNow.current && (!tasksOpenNow.current || railAwayNow.current)) { setPageChatOpen(false); setTasksOpen(true); return; }
    setTasksOpen((open) => !open);
  }, [setPageChatOpen, setTasksOpen]);
  const toggleScreen = useCallback(() => { if (screen) closeScreen(); else setScreenOpen(true); }, [screen, closeScreen]);

  const menuToggle = useMemo(() => ({ ref: menuButton, pressed: drawer, onToggle: toggleMenu }), [drawer, toggleMenu]);
  const chatToggle = useMemo(() => beside ? { ref: chatButton, pressed: chatPanel, unread: chatUnread, shelf: !home, onToggle: toggleChat } : undefined, [beside, home, chatPanel, chatUnread, toggleChat]);
  const tasksToggle = useMemo(() => ({ ref: tasksButton, pressed: railOpen, running, asking, onToggle: toggleTasks }), [railOpen, running, asking, toggleTasks]);
  const screenToggle = useMemo(() => screenAllowed ? { ref: screenButton, pressed: screen, onToggle: toggleScreen } : undefined, [screenAllowed, screen, toggleScreen]);
  const chatPanelProp = useMemo(() => chatPanelMounted ? { open: chatPanel, modal: chatModal, shown: chatMotion.shown, slide: chatMotion.toggled, onClose: closeChat, onSelect: setSelected,
    ...(overlay ? {} : { swap: { main: chatMain, page: home ? "home" as const : "shelf" as const, onToggle: toggleChatMain } }) } : undefined,
  [chatPanelMounted, chatPanel, chatModal, chatMotion.shown, chatMotion.toggled, closeChat, overlay, chatMain, home, toggleChatMain]);

  // With the conversation in the middle, "skip to content" goes to it, the main column.
  const skipTarget = study ? "study" : home && !chatMain ? "home" : shelf && !chatMain ? "shelf" : "conversation";
  return <TooltipProvider delayDuration={350} skipDelayDuration={200}><AgentNameContext.Provider value={agent}><div data-app-shell className="flex h-[var(--app-height,100dvh)] [transform:var(--app-shift,none)] flex-col">
    <a className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-card focus:p-3" href={`#${skipTarget}`} onClick={(e) => { e.preventDefault(); document.getElementById(skipTarget)?.focus(); }}>{study ? t("skip.to", { target: studyLabel(study) }) : home && !chatMain ? t("skip.home") : shelf && !chatMain ? t("skip.shelf") : t("skip.conversation")}</a>
    <AppHeader headerRef={header} connection={connection}
      title={study ? t("nav.study") : home ? t("nav.home") : shelf ? t("nav.shelf") : session?.kind === "group" || session?.kind === "space" ? session.title : t("nav.conversation")}
      menu={menuToggle} chat={chatToggle} tasks={tasksToggle} screen={screenToggle} onCommand={openCommand}
      permissions={!study && !home && !shelf && session?.kind === "group" ? `#study/groups/${session.id}` : undefined} />
    <div data-arrive={arriving} onAnimationEnd={arriving ? onArrived : undefined} className="flex min-h-0 flex-1 min-overlay:overflow-hidden">
      {phone && drawerMotion.mounted && <div aria-hidden="true" data-slot="scrim" onClick={() => closeMenu()} data-state={drawerMotion.shown ? "open" : "closed"}
        className="fixed inset-0 top-(--app-header) z-20 bg-[#1a1612]/25 backdrop-blur-[2px] transition-opacity dark:bg-black/45 duration-(--motion-move) data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0" />}
      <Sidebar sidebarRef={sidebar} view={view} onNavigate={openPlace} anticipate={anticipate} drawer={drawer} drawerShown={drawer && drawerMotion.shown} drawerMounted={drawerMotion.mounted} phone={phone} inert={tasksModal || chatModal}
        sessions={sessions} ownerId={ownerId} session={session} onSelect={setSelected} onOpenSpace={openSession} closeDrawer={closeMenu} theme={theme} onTheme={setTheme} store={store} />
      {study && <ConnectedStudy store={store} page={study} onPage={onStudyPage} session={session} reload={revision} inert={modal} focus={studyFocus} bootstrap={bootstrap} live={connection === "live"} onAskTodo={ownerId ? askTodo : undefined} />}
      {home && <ConnectedHome store={store} bootstrap={bootstrap} inert={modal} side={chatMain} />}
      {shelf && <ChunkBoundary what={t("nav.shelf")} className={chatMain ? "order-1 min-h-0 w-[clamp(280px,28vw,420px)] shrink-0" : "min-h-0 min-w-0 flex-1"}>
        <ShelfPage folder={shelf.folder} name={shelf.name} inert={modal} mutator={shelfMutator} onAsk={ownerId ? askShelf : undefined} side={chatMain} crowded={!overlay && (chatPanelMounted || (railMounted && !railAway))} /></ChunkBoundary>}
      {beside && overlay && chatMotion.mounted && <div aria-hidden="true" data-slot="scrim" data-testid="chat-scrim" onClick={closeChat} data-state={chatMotion.shown ? "open" : "closed"}
        className={`${scrim} transition-opacity duration-(--motion-move) data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0`} />}
      <ActivityEnvProvider value={activityEnv}>
      <ToolPictureViewer>
      <Conversation store={store} agent={agent} session={session} sessionId={selectedId} ownerConversation={ownerConversation}
        history={history} hidden={!!study || (beside && !chatPanelMounted)} inert={tasksModal || drawer || (chatPanelMounted && !chatPanel)}
        panel={chatPanelProp} />
      </ToolPictureViewer>
      </ActivityEnvProvider>
      {/* Narrow screens: the rail slides over the chat above a dimmed backdrop
          and stays mounted for the closing transition. Wide: see railMounted. */}
      {railMotion.mounted && overlay && <div aria-hidden="true" data-slot="scrim" onClick={closeTasks} data-state={railMotion.shown ? "open" : "closed"}
        className={`${scrim} transition-opacity duration-(--motion-move) data-[state=closed]:pointer-events-none data-[state=closed]:opacity-0`} />}
      {railMounted && <aside ref={rail} id="tasks-rail" aria-label={t("header.tasks")} data-state={railMotion.shown && railBack.shown ? "open" : "closed"} data-slide={railMotion.toggled || railBack.toggled || undefined} inert={!railOpen || undefined} hidden={!railBack.mounted || undefined} {...(tasksModal ? { role: "dialog", "aria-modal": true, tabIndex: -1 } : {})}
        style={overlay ? undefined : { width: railWidth, "--rail-w": `${railWidth}px` } as CSSProperties}
        className="group/rail relative order-2 outline-none flex min-h-0 w-[300px] shrink-0 flex-col overflow-hidden min-overlay:pr-2 min-overlay:pb-2 min-overlay:transition-[margin-right] min-overlay:duration-(--motion-move) min-overlay:ease-(--ease-soft) min-overlay:data-[slide]:starting:-mr-(--rail-w) min-overlay:data-[state=closed]:-mr-(--rail-w) max-overlay:fixed max-overlay:top-(--app-header) max-overlay:right-0 max-overlay:bottom-0 max-overlay:z-30 max-overlay:w-[min(340px,88vw)] max-overlay:bg-background max-overlay:px-3 max-overlay:pt-3 max-overlay:pb-4 max-overlay:shadow-2xl max-overlay:transition-transform max-overlay:duration-(--motion-move) max-overlay:data-[state=closed]:translate-x-full max-phone:pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div data-slot="tasks-panel" className="flex min-h-0 flex-1 flex-col min-overlay:rounded-2xl min-overlay:bg-sidebar-surface min-overlay:px-2.5 min-overlay:pt-3 min-overlay:pb-2"><div className="flex min-h-0 min-w-[246px] flex-1 flex-col">
          <ConnectedTasksRail store={store} sessions={sessions} onClose={closeTasks} control={taskControl} subsessions={railSubsessions}
            openedSub={openedSub} openSubRequest={openSubRequest} onOpenSub={setOpenedSub} onShowAmbient={setWatchersShown} onScheduledNavigate={onScheduledNavigate} onReady={onRailReady} />
        </div></div>
        {railSize.separator && <div {...railSize.separator}
          className="group/handle absolute inset-y-0 left-0 z-10 w-2 cursor-col-resize touch-none outline-none">
          <span className="absolute inset-y-4 left-0 w-px transition-colors group-hover/handle:bg-primary/50 group-focus-visible/handle:bg-primary" />
          <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-0 h-7 w-[3px] -translate-x-px -translate-y-1/2 rounded-full bg-primary/70 fade-0 transition-[--fade] group-hover/handle:fade-100 group-focus-visible/handle:fade-100" /></div>}</aside>}
      {/* While dragging only this guide moves (a transform); the rail and the chat resize once, on release. */}
      {railSize.separator && <div ref={railSize.guide} data-testid="rail-guide" hidden aria-hidden="true" className="pointer-events-none fixed inset-y-0 left-0 z-40 w-0.5 bg-primary/70" />}
    </div>
    {screenMotion.mounted && <ChunkBoundary what={t("chunk.screen")} className="fixed right-4 bottom-4 z-40 rounded-xl border bg-card shadow-md"><ScreenWindow bootstrap={bootstrap} refresh={store.refreshBootstrap} live={connection === "live"} compact={phone} shown={screenMotion.shown} onClose={closeScreen} /></ChunkBoundary>}
    {takeoverOpen && <ChunkBoundary what={t("chunk.takeover")} className="fixed right-4 bottom-4 z-50 rounded-xl border bg-card shadow-md">
      <TakeoverViewer key={takeoverOpen.ticket.token} open={takeoverOpen} bootstrap={bootstrap} refresh={store.refreshBootstrap} touch={coarse}
        closed={connection === "live" && !takeovers.some((takeover) => takeover.id === takeoverOpen.id)} /></ChunkBoundary>}
    {commandMounted && <ChunkBoundary what={t("command.trigger")} className={commandOpen ? "fixed right-4 bottom-4 z-40 rounded-xl border bg-card shadow-md" : "hidden"}>
      <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} view={view} study={study} sessions={sessions} ownerId={ownerId} selectedSessionId={selectedId} theme={theme}
        onNavigate={openPlace} onStudyPage={onStudyPage} onOpenSession={openSession} onTheme={setTheme} onToggleTasks={toggleTasks} />
    </ChunkBoundary>}
  </div></AgentNameContext.Provider></TooltipProvider>;
}

// The entrance plays from the first render (intro.ts).
startIntro();
// Focus rings and focus-opened tooltips follow the keyboard, not a click or a tap (input-modality.ts).
trackInputModality();
keepDroppedFilesFromBrowser();
createRoot(document.getElementById("root")!).render(<MotionProvider><App /></MotionProvider>);
