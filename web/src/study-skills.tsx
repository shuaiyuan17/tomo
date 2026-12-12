import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import type { WebSkill, WebSkillsView } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { useResource } from "./study-data.js";
import { useToggleHeight } from "./motion.js";
import { registerNamespace, Trans, useTranslation } from "./i18n/index.js";
import { skills as enSkills } from "./i18n/catalogs/en/skills.js";
import { skills as zhSkills } from "./i18n/catalogs/zh-Hans/skills.js";
import { card, Empty, meta, Status } from "./study-ui.js";

registerNamespace("skills", enSkills, zhSkills);

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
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
export function groupSkills(skills: WebSkill[]): Group[] {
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

/** A description this long may not fit in three lines: the card offers the rest even where layout cannot be measured. */
const LONG_DESCRIPTION = 140;

function SkillCard({ skill }: { skill: WebSkill }) {
  const { t } = useTranslation("skills");
  const [open, setOpen] = useState(false);
  const title = skill.plugin ? skill.name.slice(skill.plugin.length + 1) : skill.name;
  // Clipped as laid out (narrow cards, wide characters), or long enough that it would be.
  const text = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node || open) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, skill.description]);
  useToggleHeight(text, open, { clamp: true });
  const long = clipped || skill.description.length > LONG_DESCRIPTION;
  return <li className={cn(card, "flex min-w-0 flex-col px-4 py-3.5")}>
    <h3 className="m-0 font-mono text-[13.5px] font-medium [overflow-wrap:anywhere]">{title}</h3>
    <p ref={text} className={cn("mt-1.5 mb-0 text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]", !open && "line-clamp-3")}
      title={!open && skill.description ? skill.description : undefined}>{skill.description || t("noDescription")}</p>
    {long && <button type="button" className="mt-1 self-start text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("less") : t("more")}</button>}
  </li>;
}

/** The Study's Skills page: what the owner's live session loaded, else the workspace folder. Read-only. */
export function Skills({ reload }: { reload: number }) {
  const { t } = useTranslation("skills");
  const agent = useAgentName();
  const [resource] = useResource<WebSkillsView>("/skills", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const groups = useMemo(() => groupSkills(value?.skills ?? []), [value]);
  const count = value?.skills.length ?? 0;
  // The folder this Tomo loads skills from (a custom workspace too); the usual one when the server cannot say.
  const folder = value?.folder ?? "~/.tomo/workspace/.claude/skills/";
  const howToAdd = <Trans t={t} ns="skills" i18nKey="howToAdd" values={{ agent, folder }}
    components={{ file: <span className="font-mono" />, path: <span className="font-mono [overflow-wrap:anywhere]" /> }} />;
  return <Status resource={resource}>
    {value && <>
      <p className={cn(meta, "mt-0 mb-4")} data-skills-source={value.source}>{t(sourceKey(value))}</p>
      {!count && value.source !== "unavailable" && <Empty icon={<Sparkles strokeWidth={1.75} />}><span className="block">{t("empty")}</span><span className="mt-1 block">{howToAdd}</span></Empty>}
      {groups.map((group) => <section key={group.key} className="mb-6" data-skills-group={group.key}>
        <h2 className="m-0 mb-2.5 flex items-baseline gap-2 text-[13px] font-medium">
          {group.kind === "own" ? t("group.own") : group.kind === "builtIn" ? t("group.builtIn") : <>{t("group.plugin")} <span className="font-mono">{group.plugin}</span></>}
          <span className={meta}>{group.skills.length}</span></h2>
        <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">{group.skills.map((skill) => <SkillCard key={skill.name} skill={skill} />)}</ul>
      </section>)}
      {value.truncated && <p className={cn(meta, "mt-0")}>{t("truncated", { shown: count })}</p>}
      {count > 0 && <p className={cn(meta, "mt-2 mb-0")}>{howToAdd}</p>}
    </>}
  </Status>;
}
