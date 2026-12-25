import { useMemo, type ReactNode } from "react";
import { ChevronRight, Lock, SlidersHorizontal } from "lucide-react";
import type { WebConfigField, WebConfigView } from "../../src/web/protocol.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { i18n, useTranslation } from "./i18n/index.js";
import { LanguageSetting } from "./language-setting.js";
import { formatWhen, useResource } from "./study-data.js";
import { Chip, foldChevron, foldTrigger, settingList } from "./study-form.js";
import { StudySettings } from "./study-settings.js";
import { Empty, gutter, meta, SectionHeading, Status, type Mutator } from "./study-ui.js";
import { VoiceSetting } from "./voice-setting.js";

function formatValue(field: WebConfigField): ReactNode {
  const t = i18n.getFixedT(null, "study");
  if (field.secret) return <span className="flex items-center gap-1.5 text-muted-foreground"><Lock className="size-3 shrink-0" aria-hidden="true" />
    {!field.set ? t("config.notSet") : field.length !== undefined ? <><span aria-hidden="true" className="font-mono tracking-widest">•••</span><span className="sr-only">{t("config.hidden")}</span><span className="font-mono text-[11px]">{t("config.chars", { count: field.length })}</span></> : t("config.set")}</span>;
  const value = field.value;
  if (value === undefined || value === null || value === "") return <span className="text-muted-foreground">—</span>;
  if (Array.isArray(value)) return value.length ? <span className="font-mono text-xs [overflow-wrap:anywhere]">{value.map(String).join(", ")}</span> : <span className="text-muted-foreground">{t("config.empty")}</span>;
  if (typeof value === "boolean") return <Chip className={cn("font-mono text-[11px] font-normal", value && "text-foreground")}>{String(value)}</Chip>;
  if (typeof value === "object") return <span className="text-muted-foreground">{t("config.empty")}</span>;
  return <span className="font-mono text-xs [overflow-wrap:anywhere]">{String(value)}</span>;
}

/**
 * The Study's Config page, one column of settings: this browser's language, the voice language, the everyday
 * keys of config.json (each saved as it is changed), then the saved file itself, read-only, a fold per top-level key.
 */
export function Config({ reload, mutator }: { reload: number; mutator: Mutator }) {
  const { t } = useTranslation(["study", "common"]);
  const [resource] = useResource<WebConfigView>("/config", reload);
  const value = resource.state === "ready" ? resource.value : undefined;
  const groups = useMemo(() => {
    const map = new Map<string, WebConfigField[]>();
    for (const field of value?.fields ?? []) {
      const [top, ...below] = field.path;
      const group = top !== undefined && below.length ? top : "general";
      let bucket = map.get(group);
      if (!bucket) { bucket = []; map.set(group, bucket); }
      bucket.push(field);
    }
    return [...map].sort(([a], [b]) => a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b));
  }, [value]);
  return <div className="space-y-[22px]">
    <section aria-labelledby="language-section">
      <SectionHeading id="language-section">{t("common:language.section")}</SectionHeading>
      <ul className={settingList}><LanguageSetting /></ul>
    </section>
    <section aria-labelledby="voice-section">
      <SectionHeading id="voice-section">{t("common:voice.heading")}</SectionHeading>
      <ul className={settingList}><VoiceSetting reload={reload} mutator={mutator} /></ul>
    </section>
    <StudySettings reload={reload} mutator={mutator} />
    <section aria-labelledby="config-saved">
      <SectionHeading id="config-saved" className="mb-1.5">{t("config.heading")}</SectionHeading>
      <Status resource={resource} empty={value?.missing ? <Empty icon={<SlidersHorizontal strokeWidth={1.75} />}>{t("config.missing")}</Empty> : undefined}>
        {value && <>
          <p className={cn(meta, gutter, "mt-0 mb-2")}>{t("config.note", { when: formatWhen(value.modifiedAt) })}</p>
          {groups.map(([group, fields], index) => <Collapsible key={group} defaultOpen={index < 3} data-config-group={group}>
            <CollapsibleTrigger data-press="row" className={cn(foldTrigger, "w-full rounded-[10px] px-3 py-[7px] hover:bg-foreground/[0.05]")}>
              <ChevronRight className={foldChevron} aria-hidden="true" />
              <span className={cn("min-w-0 truncate text-[13px] leading-5 font-medium text-foreground", group !== "general" && "font-mono text-[12.5px]")}>{group === "general" ? t("config.general") : group}</span>
              <span className="shrink-0 text-[12px] tabular-nums">{fields.length}</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="pb-2.5">
              <dl className="mt-0 mr-3 mb-0 ml-[30px] divide-y">{fields.map((field) =>
                <div key={field.path.join(".")} className="grid grid-cols-1 gap-x-4 gap-y-0.5 py-2 text-[13px] leading-[18px] @min-[520px]/study:grid-cols-[minmax(0,15.5rem)_minmax(0,1fr)]">
                  <dt className="font-mono text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]">{(group === "general" ? field.path : field.path.slice(1)).join(".")}</dt>
                  <dd className="m-0 min-w-0">{formatValue(field)}</dd></div>)}</dl>
            </CollapsibleContent>
          </Collapsible>)}
          {value.truncated && <p className={cn(meta, gutter, "mt-2 mb-0")}>{t("config.truncated")}</p>}
        </>}
      </Status>
    </section>
  </div>;
}
