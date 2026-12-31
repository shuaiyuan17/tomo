import { Fragment, useEffect, useMemo, useRef } from "react";
import { ChevronDown, MessageCircle, Users } from "lucide-react";
import type { WebSession } from "../../src/web/protocol.js";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTranslation } from "./i18n/index.js";
import { inputModality } from "./input-modality.js";
import { panelSessions } from "./session-order.js";
import { SpaceIcon } from "./space-icon.js";
import { asksOwner, spaceLabel } from "./spaces.js";
import { StatusMark } from "./status-mark.js";
import { useWebSelector, type WebStore } from "./use-web.js";

/**
 * The name over the conversation beside Home or the Shelf. Pressed, it lists the owner's own conversation and the
 * spaces, as the sidebar does; a pick changes the one selected conversation (the sidebar's too) and the page stays.
 * With nothing else to go to it is only a name.
 */
export function ConversationSwitch({ store, session, sessionId, onSelect }: {
  store: WebStore; session?: WebSession; sessionId: string; onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const sessions = useWebSelector(store, (s) => s.bootstrap?.sessions);
  const ownerId = useWebSelector(store, (s) => s.bootstrap?.ownerId);
  const listed = useMemo(() => panelSessions(sessions ?? [], ownerId, sessionId), [sessions, ownerId, sessionId]);
  const trigger = useRef<HTMLButtonElement>(null);
  // Picked with the pointer, focus goes back to the name without the keyboard's ring (as in the sidebar's picker).
  const byPointer = useRef(false);
  const nameOf = (s: WebSession) => s.kind === "dm" ? t("nav.conversation") : s.title;
  const name = session ? nameOf(session) : listed.length && sessionId !== ownerId ? t("sidebar.choose") : t("nav.conversation");
  const heading = "m-0 min-w-0 text-ui font-medium text-muted-foreground";
  if (!listed.some((s) => s.id !== sessionId)) return <h2 className={`${heading} truncate`}>{name}</h2>;
  return <h2 className={`${heading} -ml-2`}>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} variant="quiet" size="xs" data-chat-switch aria-label={t("sidebar.switchFrom", { title: name })}
          className="max-w-full text-ui data-[state=open]:bg-hover data-[state=open]:text-foreground pointer-coarse:h-9 max-phone:h-9">
          <span className="truncate" title={name}>{name}</span><ChevronDown strokeWidth={1.75} /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" collisionPadding={6} className="w-60 max-w-[calc(100vw-0.75rem)] rounded-xl p-1"
        onPointerDown={() => { byPointer.current = true; }} onKeyDown={() => { byPointer.current = false; }}
        onCloseAutoFocus={(event) => {
          if (byPointer.current) { event.preventDefault(); trigger.current?.focus({ focusVisible: false } as FocusOptions); }
          byPointer.current = false;
        }}>
        <DropdownMenuRadioGroup aria-label={t("sidebar.picker")} value={sessionId} onValueChange={onSelect}>
          {listed.map((s, i) => <Fragment key={s.id}>
            {s.kind === "space" && i > 0 && listed[i - 1]!.kind !== "space" && <DropdownMenuSeparator />}
            <Choice store={store} session={s} name={nameOf(s)} current={s.id === sessionId} />
          </Fragment>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </h2>;
}

function Choice({ store, session, name, current }: { store: WebStore; session: WebSession; name: string; current: boolean }) {
  const { t } = useTranslation();
  // Spaces only, as in the sidebar.
  const asks = useWebSelector(store, asksOwner(session.id)) && session.kind === "space";
  // A long list opens at the current one, a frame on: the menu has its height only once it is placed.
  const row = useRef<HTMLDivElement>(null);
  const opensHere = useRef(current);
  useEffect(() => {
    if (!opensHere.current) return;
    const frame = requestAnimationFrame(() => { if (inputModality() === "keyboard") row.current?.focus(); else row.current?.scrollIntoView({ block: "nearest" }); });
    return () => cancelAnimationFrame(frame);
  }, []);
  return <DropdownMenuRadioItem ref={row} value={session.id} indicator="check" aria-label={spaceLabel(t, session, asks)} className="rounded-lg py-2 text-ui max-phone:min-h-10">
    <span className="flex shrink-0 text-muted-foreground">{session.kind === "space" ? <SpaceIcon icon={session.icon} /> : session.kind === "group" ? <Users strokeWidth={1.75} /> : <MessageCircle strokeWidth={1.75} />}</span>
    <span className="min-w-0 truncate" title={name}>{name}</span>
    {asks && <span className="ml-auto flex shrink-0 pl-2"><StatusMark status="needsYou" /></span>}
    {session.kind === "group" && <span className="ml-auto shrink-0 pl-2 text-micro text-muted-foreground">{t("sidebar.readOnlyTag")}</span>}
  </DropdownMenuRadioItem>;
}
