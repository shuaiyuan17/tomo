import { useMemo } from "react";
import { Sparkles } from "lucide-react";
import type { WebSkill, WebSkillsView } from "../../src/web/protocol.js";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useAgentName } from "./agent-name.js";
import { useResource } from "./study-data.js";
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
/** Your own skills first, then the bundled ones, then each plugin's; by name within. */
const rank = (skill: WebSkill) => skill.plugin ? 2 : isBuiltIn(skill) ? 1 : 0;

/** The Study's Skills page: what the owner's live session loaded, else the workspace folder. Read-only. */
export function Skills({ reload }: { reload: number }) {
  const { t } = useTranslation("skills");
  const agent = useAgentName();
  const [resource] = useResource<WebSkillsView>("/skills", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const rows = useMemo(() => [...value?.skills ?? []].sort((a, b) => rank(a) - rank(b) || (a.plugin ?? "").localeCompare(b.plugin ?? "") || a.name.localeCompare(b.name)), [value]);
  // The folder this Tomo loads skills from (a custom workspace too); the usual one when the server cannot say.
  const folder = value?.folder ?? "~/.tomo/workspace/.claude/skills/";
  const howToAdd = <Trans t={t} ns="skills" i18nKey="howToAdd" values={{ agent, folder }}
    components={{ file: <span className="font-mono" />, path: <span className="font-mono [overflow-wrap:anywhere]" /> }} />;
  return <Status resource={resource}>
    {value && <>
      <p className={cn(meta, "mt-0 mb-3")} data-skills-source={value.source}>{t(sourceKey(value))}</p>
      {!rows.length && value.source !== "unavailable" && <Empty icon={<Sparkles strokeWidth={1.75} />}><span className="block">{t("empty")}</span><span className="mt-1 block">{howToAdd}</span></Empty>}
      {rows.length > 0 && <ul className="m-0 list-none space-y-3 p-0">{rows.map((skill) => {
        const title = skill.plugin ? skill.name.slice(skill.plugin.length + 1) : skill.name;
        return <li key={skill.name} className={cn(card, "px-5 py-4")}>
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 font-mono text-[14px] font-medium [overflow-wrap:anywhere]">{title}</h2>
            {isBuiltIn(skill) && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("builtIn")}</Badge>}
            {skill.plugin && <Badge variant="outline" className="rounded-md text-[11px] font-normal tracking-[0.02em]">{t("plugin", { name: skill.plugin })}</Badge>}</div>
          <p className="mt-1.5 mb-0 text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{skill.description || t("noDescription")}</p>
        </li>;
      })}</ul>}
      {value.truncated && <p className={cn(meta, "mt-3")}>{t("truncated", { shown: rows.length })}</p>}
      {rows.length > 0 && <p className={cn(meta, "mt-4 mb-0")}>{howToAdd}</p>}
    </>}
  </Status>;
}
