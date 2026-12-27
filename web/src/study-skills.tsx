import { useMemo, useState } from "react";
import { Puzzle, Sparkles } from "lucide-react";
import type { WebSkill, WebSkillsView } from "../../src/web/protocol.js";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { useResource } from "./study-data.js";
import { registerNamespace, Trans, useTranslation } from "./i18n/index.js";
import { skills as enSkills } from "./i18n/catalogs/en/skills.js";
import { skills as zhSkills } from "./i18n/catalogs/zh-Hans/skills.js";
import { Empty, gutter, meta, row, rowHover, SectionHeading, Status } from "./study-ui.js";

registerNamespace("skills", enSkills, zhSkills);

// i18n-dynamic: skills:source.*

const SOURCE = { live: "source.live", disk: "source.disk", unavailable: "source.unavailable", diskNoAnswer: "source.diskNoAnswer" } as const;
/** The folder listing says so apart when a live session exists but did not answer in time. */
function sourceKey(value: WebSkillsView) {
  if (value.source === "disk" && value.noLive === "no-answer") return SOURCE.diskNoAnswer;
  return SOURCE[value.source];
}

/** Bundled skills are copied in as `tomo-<name>` (src/workspace/bundled-skills.ts). */
const isBuiltIn = (skill: WebSkill) => !skill.plugin && skill.name.startsWith("tomo-");

/** One section of the page: your own skills, the bundled ones, or one plugin's. */
interface Group { key: string; kind: "own" | "builtIn" | "plugin"; plugin?: string; skills: WebSkill[] }

/** Your own skills first, then the bundled ones, then each plugin's (by plugin name); by name within. */
function groupSkills(skills: WebSkill[]): Group[] {
  const own: WebSkill[] = []; const builtIn: WebSkill[] = []; const plugins = new Map<string, WebSkill[]>();
  for (const skill of skills) {
    if (skill.plugin) plugins.set(skill.plugin, [...plugins.get(skill.plugin) ?? [], skill]);
    else (isBuiltIn(skill) ? builtIn : own).push(skill);
  }
  const byName = (list: WebSkill[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...own.length ? [{ key: "own", kind: "own" as const, skills: byName(own) }] : [],
    ...builtIn.length ? [{ key: "built-in", kind: "builtIn" as const, skills: byName(builtIn) }] : [],
    ...[...plugins.keys()].sort((a, b) => a.localeCompare(b)).map((plugin) => ({ key: `plugin:${plugin}`, kind: "plugin" as const, plugin, skills: byName(plugins.get(plugin)!) })),
  ];
}

/** The icon alone, in its kind's colour: every row of a section has the same one, and the section's heading says the kind. */
const FACE = {
  own: "text-primary",
  builtIn: "text-muted-foreground",
  plugin: "text-(--tok-fn)",
} as const satisfies Record<Group["kind"], string>;

/** A skill's own name: a plugin's without the plugin in front. */
const skillTitle = (skill: WebSkill) => skill.plugin ? skill.name.slice(skill.plugin.length + 1) : skill.name;

/** One skill in the list: its name and the start of what it does. The row opens the whole of it. */
function SkillRow({ skill, kind, onOpen }: { skill: WebSkill; kind: Group["kind"]; onOpen: () => void }) {
  const { t } = useTranslation("skills");
  const Icon = kind === "plugin" ? Puzzle : Sparkles;
  return <li className="flex min-w-0">
    <button type="button" data-press="row" data-skill={skill.name} aria-haspopup="dialog" onClick={onOpen}
      className={cn(row, rowHover, "flex min-w-0 flex-1 items-start gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset")}>
      <span aria-hidden="true" className={cn("mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg", FACE[kind])}><Icon className="size-[18px]" strokeWidth={1.75} /></span>
      <span className="min-w-0 flex-1">
        <span data-skill-name="" className="block truncate font-mono text-[13px] leading-5 font-medium">{skillTitle(skill)}</span>
        <span data-skill-text="" className="mt-0.5 line-clamp-2 text-[13px] leading-[19px] text-muted-foreground [overflow-wrap:anywhere]">{skill.description || t("noDescription")}</span>
      </span>
    </button>
  </li>;
}

/** The Study's Skills page: what the owner's live session loaded, else the workspace folder. Read-only. */
export function Skills({ reload }: { reload: number }) {
  const { t } = useTranslation(["skills", "common"]);
  const agent = useAgentName();
  const [resource] = useResource<WebSkillsView>("/skills", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const groups = useMemo(() => groupSkills(value?.skills ?? []), [value]);
  const count = value?.skills.length ?? 0;
  // The skill whose dialog is open; the last one stays while the dialog fades out.
  const [open, setOpen] = useState<{ skill: WebSkill; kind: Group["kind"] } | null>(null);
  const [shown, setShown] = useState(open);
  if (open && open !== shown) setShown(open);
  // The folder this Tomo loads skills from (a custom workspace too); the usual one when the server cannot say.
  const folder = value?.folder ?? "~/.tomo/workspace/.claude/skills/";
  const howToAdd = <Trans t={t} ns="skills" i18nKey="howToAdd" values={{ agent, folder }}
    components={{ file: <span className="font-mono" />, path: <span className="font-mono [overflow-wrap:anywhere]" /> }} />;
  const groupName = (kind: Group["kind"], plugin?: string | null) => kind === "own" ? t("group.own") : kind === "builtIn" ? t("group.builtIn") : <>{t("group.plugin")} <span className="font-mono">{plugin}</span></>;
  return <Status resource={resource}>
    {value && <>
      <p className={cn(gutter, "mt-0 mb-[22px] text-[13px] leading-5 text-muted-foreground")} data-skills-source={value.source}>{t(sourceKey(value))}</p>
      {!count && value.source !== "unavailable" && <Empty icon={<Sparkles strokeWidth={1.75} />}><span className="block">{t("empty")}</span><span className="mt-1 block">{howToAdd}</span></Empty>}
      {groups.map((group) => <section key={group.key} className="mb-[22px]" data-skills-group={group.key}>
        <SectionHeading count={group.skills.length}>{groupName(group.kind, group.plugin)}</SectionHeading>
        <ul className="m-0 grid list-none grid-cols-1 gap-x-3 gap-y-px p-0 @min-[640px]/study:grid-cols-2">
          {group.skills.map((skill) => <SkillRow key={skill.name} skill={skill} kind={group.kind} onOpen={() => setOpen({ skill, kind: group.kind })} />)}</ul>
      </section>)}
      {value.truncated && <p className={cn(meta, gutter, "mt-0")}>{t("truncated", { shown: count })}</p>}
      {count > 0 && <p className={cn(meta, gutter, "mt-2 mb-0")}>{howToAdd}</p>}
      <Dialog open={open !== null} onOpenChange={(next) => { if (!next) setOpen(null); }} closeLabel={t("common:action.close")}
        title={shown && <span className="font-mono text-[15px]">{skillTitle(shown.skill)}</span>}>
        {shown && <div data-skill-dialog={shown.skill.name}>
          <p className="m-0 mb-3 inline-flex items-center gap-1 rounded-md bg-foreground/[0.07] px-2 text-[12px] leading-[22px] text-muted-foreground">{groupName(shown.kind, shown.skill.plugin)}</p>
          <p className="m-0 text-[14px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{shown.skill.description || t("noDescription")}</p>
        </div>}
      </Dialog>
    </>}
  </Status>;
}
