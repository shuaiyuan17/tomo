import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronsUpDown, Users } from "lucide-react";
import { policySettings } from "../../../src/permissions/policy-config.js";
import { policyLevel, type PolicyOpening } from "../../../src/permissions/policy-levels.js";
import type { WebGroupPolicies, WebGroupPolicy, WebGroupPolicySaveResult } from "../../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { cn } from "@/lib/utils";
import { api, ApiError, mutate } from "../api.js";
import { useTranslation } from "../i18n/index.js";
import { deferred, type Message, type MessageKey } from "../i18n/message.js";
import "../i18n/ns-groups.js";
import { holdReload } from "../safe-reload.js";
import { useResource, useRestartPolling } from "../study-data.js";
import { McpRestartNotice } from "../study-mcp.js";
import { Chip, selectField, type ChipTone } from "../study-form.js";
import { Avatar, Empty, gutter, Status, type Mutator } from "../study-ui.js";
import { foldersOf, nothingToSave } from "./draft.js";
import { GroupEditor, serverLabel, type Draft, type Refused, type Typed } from "./editor.js";

// i18n-dynamic: groups:level.*
// i18n-dynamic: groups:channel.*
// i18n-dynamic: groups:tag.*
// i18n-dynamic: groups:restart.*
// i18n-dynamic: groups:save.*

/** What is being changed, by group: kept while another group, or another page of the Study, is looked at. */
const kept = new Map<string, Draft>();
/** The folder path being typed in each. */
const typing = new Map<string, Typed>();
const typedIn = (typed: ReadonlyMap<string, Typed>, id: string) => !!typed.get(id)?.path.trim();
holdReload(() => [...kept.values()].some((draft) => !draft.saved) || [...typing.keys()].some((id) => typedIn(typing, id)));
/** For tests: start with none. */
export function forgetDrafts(): void { kept.clear(); typing.clear(); }

type Failure = Extract<WebGroupPolicySaveResult, { ok: false }>;
const SAID: Partial<Record<Failure["error"] | "epoch_changed", MessageKey>> = {
  config_unreadable: "groups:save.unreadable", config_too_large: "groups:save.tooLarge", epoch_changed: "groups:save.restarted",
  unreadable: "groups:problem.unreadable", not_found: "groups:missing",
};
const goTo = (id: string) => { window.location.hash = `study/groups/${id}`; };

/**
 * What each group chat may do on this machine (config.json `groupPolicies`):
 * the groups on the left, the chosen one's settings beside them; where the
 * page's column has no room for both, the groups in a menu on top. The daemon checks and writes
 * (src/permissions/policy-edit.ts); what the page checks is to say it sooner.
 */
export function Groups({ reload, mutator, focus }: { reload: number; mutator: Mutator; focus: string | null }) {
  const { t } = useTranslation(["groups", "common"]);
  const [resource, refetch] = useResource<WebGroupPolicies>("/group-policies", reload, { keepLast: true });
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map(kept));
  const { restarting, onRestarted } = useRestartPolling(refetch);
  // Read again right after a save, so that its answer and what it changed show together. Newer than `resource` until that is read again.
  const [fresh, setFresh] = useState<{ after: unknown; value: WebGroupPolicies } | null>(null);
  const read = resource.state === "ready" ? resource.value : undefined;
  const value = fresh && fresh.after === read ? fresh.value : read;
  const readNow = useRef(read);
  useEffect(() => { readNow.current = read; }, [read]);
  const again = async (): Promise<boolean> => {
    try { const next = await api<WebGroupPolicies>("/group-policies"); setFresh({ after: readNow.current, value: next }); return true; } catch { return false; }
  };
  const groups = useMemo(() => value?.groups ?? [], [value]);
  const [typed, setTyped] = useState<ReadonlyMap<string, Typed>>(() => new Map(typing));
  const onTyped = useCallback((id: string, value: Typed | undefined) => {
    if (value) typing.set(id, value); else typing.delete(id);
    setTyped(new Map(typing));
  }, []);
  const onDraft = useCallback((id: string, draft: Draft | undefined) => {
    if (draft) kept.set(id, draft); else kept.delete(id);
    setDrafts(new Map(kept));
  }, []);

  // A draft is over once the groups as read say the same, or say something newer than the save.
  // One of a group that is on the older settings by now, or whose entry cannot be read, has nothing to be a draft of.
  const over = useCallback((group: WebGroupPolicy, draft: Draft) => group.source === "older" || group.unreadable === true || nothingToSave(draft.entry, group.entry) || (draft.saved === true && draft.rev !== group.rev), []);
  const draftOf = (group: WebGroupPolicy): Draft | undefined => { const draft = drafts.get(group.id); return draft && !over(group, draft) ? draft : undefined; };
  useEffect(() => { if (value?.readable) for (const id of kept.keys()) if (!groups.some((group) => group.id === id)) onDraft(id, undefined); }, [value, groups, onDraft]);
  useEffect(() => { if (value?.readable) for (const id of typing.keys()) { const group = groups.find((g) => g.id === id); if (!group || group.source === "older" || group.unreadable) onTyped(id, undefined); } }, [value, groups, onTyped]);
  useEffect(() => { for (const group of groups) { const draft = kept.get(group.id); if (draft && over(group, draft)) onDraft(group.id, undefined); } }, [groups, drafts, over, onDraft]);

  /** A group's name; two of one name are told apart by the end of their ids. */
  const named = (group: WebGroupPolicy): string => {
    const title = group.title ?? t("unnamed");
    return group.title === null || groups.some((other) => other.id !== group.id && other.title === group.title) ? `${title} · ${group.tail}` : title;
  };
  /** Under a group's name: the chat it is in (which tells two groups without a name apart), then what the first level adds. */
  const summary = (group: WebGroupPolicy): string => {
    const channel = group.channel === "telegram" || group.channel === "imessage" ? t(`channel.${group.channel}`) : group.channel;
    const servers = policySettings(group.entry).mcpServers;
    const names = policyLevel(group.entry) !== "basic" || servers === "all" ? [] : [...foldersOf(group.entry).map((f) => f.path.split("/").at(-1)!), ...servers.map(serverLabel)];
    return [...(channel ? [channel] : []), ...names.slice(0, 2), ...(names.length > 2 ? [t("more_count", { count: names.length - 2 })] : [])].join(" · ");
  };
  // The first level is what a group has anyway and is not said; a wider one is the thing to see when the list is read down.
  const tags = (group: WebGroupPolicy): Array<{ text: string; tone: ChipTone }> => [
    ...(policyLevel(group.entry) !== "basic" ? [{ text: t(`level.${policyLevel(group.entry)}`), tone: "wide" as const }] : []),
    ...((draftOf(group) && !draftOf(group)!.saved) || typedIn(typed, group.id) ? [{ text: t("tag.unsaved"), tone: "warn" as const }] : []),
    ...(group.source === "older" ? [{ text: t("tag.older"), tone: "quiet" as const }] : []),
    ...(group.problems.length ? [{ text: t("tag.problem"), tone: "bad" as const }] : group.restart ? [{ text: t("tag.restart"), tone: "warn" as const }] : [])];
  const chips = (group: WebGroupPolicy) => tags(group).map((tag) => <Chip key={tag.text} tone={tag.tone}>{tag.text}</Chip>);

  const send = async (group: WebGroupPolicy, path: string, method: "PATCH" | "POST", body: object): Promise<Failure | { error: string } | undefined> => {
    if (!mutator.bootstrap) return { error: "unavailable" };
    try {
      const result = await mutate<WebGroupPolicySaveResult>(`/group-policies/${group.id}${path}`, method, { ...body, confirm: true }, mutator.bootstrap, mutator.refresh);
      return result.ok ? undefined : result;
    } catch (err) { return { error: err instanceof ApiError ? err.code : "unavailable" }; }
  };
  const said = (error: string): Message => deferred.t(SAID[error as keyof typeof SAID] ?? "groups:save.failed");
  const save = async (group: WebGroupPolicy, draft: Draft, accepted: PolicyOpening[]): Promise<Refused | undefined> => {
    const refusal = await send(group, "", "PATCH", { rev: draft.rev, entry: draft.entry, accepted });
    if (!refusal) {
      if (await again()) onDraft(group.id, undefined); else { onDraft(group.id, { ...draft, saved: true }); refetch(); }
      return undefined;
    }
    // Also after no answer at all: it may have been written.
    if (!("problems" in refusal) && !("openings" in refusal)) await again();
    const entry = draft.entry;
    if ("problems" in refusal) return { entry, problems: refusal.problems };
    if ("openings" in refusal) return { entry, openings: refusal.openings };
    return { entry, message: refusal.error === "changed" ? deferred.t("groups:save.changed") : said(refusal.error) };
  };
  const move = async (group: WebGroupPolicy): Promise<Message | undefined> => {
    if (!group.move) return said("unavailable");
    const refusal = await send(group, "/move", "POST", { rev: group.rev, move: group.move.id });
    if (!await again()) refetch();
    if (refusal && "problems" in refusal) return deferred.t("groups:older.refused", { problem: refusal.problems[0]?.message ?? "" });
    return refusal && (refusal.error === "changed" ? deferred.t("groups:save.changed") : said(refusal.error));
  };

  // With no group in the address, the first one, and then that one: the list's order may change under it.
  const first = useRef<string>(undefined);
  first.current ??= groups[0]?.id;
  const picked = groups.find((g) => g.id === (focus ?? first.current)) ?? (focus ? undefined : groups[0]);
  const section = useRef<HTMLElement>(null);
  const pickedId = picked?.id;
  useEffect(() => { const panel = section.current?.closest("[role=tabpanel]"); if (panel) panel.scrollTop = 0; }, [pickedId]);
  const writable = mutator.live && !!mutator.bootstrap;
  const pill = useId();
  return <Status resource={resource} empty={value?.readable && !groups.length ? <Empty icon={<Users strokeWidth={1.75} />}>{t("empty")}</Empty> : undefined}>
    {value && !value.readable ? <Alert variant="destructive" className="mx-3 w-auto"><AlertCircle aria-hidden="true" /><AlertDescription>{t("problem.config")}</AlertDescription></Alert> : value && <>
    {!value.inForce && <Alert variant="destructive" className="mx-3 mb-5 w-auto"><AlertCircle aria-hidden="true" /><AlertDescription className="text-[13px]">{t("problem.notInForce")}
      <span className="mt-0.5 block font-mono text-[11px] leading-[17px] [overflow-wrap:anywhere]">{value.problems[0]}</span></AlertDescription></Alert>}
    {/* Side by side only where the column holds both; else the list is the menu above the settings. */}
    <div className="grid grid-cols-1 gap-3 @min-[760px]/study:grid-cols-[236px_minmax(0,1fr)] @min-[760px]/study:gap-7">
      <nav aria-label={t("list")} className="sticky top-0 hidden max-h-[calc(100dvh-10rem)] self-start overflow-y-auto @min-[760px]/study:block"><ul className="isolate m-0 list-none space-y-px p-0">{groups.map((g) => <li key={g.id}>
        <button type="button" data-press="row" aria-current={g.id === picked?.id ? "true" : undefined} onClick={() => goTo(g.id)}
          className="relative flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] border-0 bg-transparent px-3 py-2 text-left text-foreground outline-none transition-colors hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-[current=true]:hover:bg-transparent">
          {/* A step lighter than the Study's index beside it: this list is inside the page that one picked. */}
          {g.id === picked?.id && <SelectionPill layoutId={pill} selected={g.id} radius={10} className="bg-foreground/[0.055]" />}
          <Avatar name={g.title ?? ""} size="list" className={selectionContent}>{g.title === null ? <Users className="size-3.5" strokeWidth={1.75} /> : undefined}</Avatar>
          <span className={cn(selectionContent, "min-w-0 flex-1")}><span className="block truncate text-[13.5px] leading-5 font-medium">{named(g)}</span><span className="block truncate text-[12px] leading-[17px] text-muted-foreground">{summary(g)}</span></span>
          {tags(g).length > 0 && <span className={cn(selectionContent, "flex shrink-0 flex-col items-end gap-0.5")}>{chips(g)}</span>}</button></li>)}</ul></nav>
      <div className={cn(gutter, "min-w-0 @min-[760px]/study:hidden")}>
        <DropdownMenu modal={false}><DropdownMenuTrigger asChild><Button variant="outline" aria-label={`${t("choose")}: ${picked ? named(picked) : ""}`} className={cn(selectField, "w-full max-w-full @min-[480px]/study:w-auto @min-[480px]/study:min-w-64")}>
          <span className="flex min-w-0 items-center gap-2"><span className="truncate font-medium">{picked ? named(picked) : t("choose")}</span>{picked && chips(picked)}</span>
          <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[60vh] w-(--radix-dropdown-menu-trigger-width) max-w-[calc(100vw-2rem)] min-w-64 overflow-y-auto rounded-xl p-1"><DropdownMenuRadioGroup value={picked?.id} onValueChange={goTo}>
            {groups.map((g) => <DropdownMenuRadioItem key={g.id} value={g.id} className="rounded-lg py-2"><span className="min-w-0"><span className="block truncate text-[13.5px]">{named(g)}</span>
              <span className="block truncate text-[12px] text-muted-foreground">{[summary(g), ...tags(g).map((tag) => tag.text)].join(" · ")}</span></span></DropdownMenuRadioItem>)}</DropdownMenuRadioGroup></DropdownMenuContent></DropdownMenu>
      </div>
      {picked ? <section ref={section} aria-label={named(picked)} className="min-w-0">
        <h2 className={cn(gutter, "m-0 mb-3 hidden truncate text-[15px] leading-6 font-medium @min-[760px]/study:block")}>{named(picked)}</h2>
        {(picked.restart || restarting) && <McpRestartNotice className="mb-3" mutator={mutator} started={restarting} onRestarted={onRestarted} notice={picked.restart ? t(`restart.${picked.restart === "access" && picked.entry.preset !== "owner" ? "stillOwner" : picked.restart}`) : undefined} />}
        {picked.unreadable ? <p role="alert" className={cn(gutter, "m-0 text-[13px] leading-5 text-destructive")}>{t("problem.unreadable")}<span className="mt-1 block font-mono text-[11px] leading-[17px] [overflow-wrap:anywhere]">{picked.problems[0]?.message}</span></p>
          : <GroupEditor key={picked.id} group={picked} title={named(picked)} servers={value.servers} draft={draftOf(picked)} onDraft={(draft) => onDraft(picked.id, draft)} typed={typed.get(picked.id)} onTyped={(next) => onTyped(picked.id, next)}
            writable={writable} save={(draft, accepted) => save(picked, draft, accepted)} move={() => move(picked)} />}
      </section> : <p className={cn(gutter, "m-0 text-[13px] text-muted-foreground")}>{t("missing")}</p>}
    </div></>}
  </Status>;
}
