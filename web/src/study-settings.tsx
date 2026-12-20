import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronsUpDown } from "lucide-react";
import type { WebSetting, WebSettingKey, WebSettings, WebSettingSaveResult, WebSettingValue } from "../../src/web/protocol.js";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ApiError, mutate } from "./api.js";
import { useTranslation } from "./i18n/index.js";
import { McpRestartNotice } from "./study-mcp.js";
import { useResource, useRestartPolling } from "./study-data.js";
import { card, meta, type Mutator } from "./study-ui.js";

/** Keys this file picks at runtime, from literal maps (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: study:settings.key.*
// i18n-dynamic: study:settings.option.*
// i18n-dynamic: study:settings.error.*

/** The order on the page: where messages go and how Tomo thinks first, then switches, then the city. */
const ORDER: readonly WebSettingKey[] = ["proactiveDelivery", "model", "effort", "locale", "showThinking", "steering", "notifyOwnerOnSuppressedErrors", "continuity", "city"];
/** Picked from a list; "Default" (null) first where the file may leave it unset. */
const UNSET_FIRST: ReadonlySet<WebSettingKey> = new Set(["effort", "locale"]);
const OPTION_KEY: Record<string, string> = { "app-only": "appOnly", "zh-Hans": "zhHans" };
const ERRORS = new Set(["changed", "invalid", "env_override", "persist_failed", "config_unreadable", "epoch_changed"]);

/**
 * The Study's Settings (Config page): everyday config.json keys, each saved
 * on its own as it is changed (src/settings/web-settings.ts). A key read only
 * at start is confirmed first and marked until Tomo restarts, with Restart on
 * top. A change shows at once and goes back if the save is refused.
 */
export function SettingsCard({ reload, mutator }: { reload: number; mutator: Mutator }) {
  const { t } = useTranslation(["study", "common"]);
  // keepLast: across a restart (the poll meets the daemon away) the card and its notice stay as they were.
  const [resource, refetch] = useResource<WebSettings>("/settings", reload, { keepLast: true });
  const { restarting, onRestarted } = useRestartPolling(refetch);
  /** What a save answered, over what the page loaded. */
  const [saved, setSaved] = useState<Partial<Record<WebSettingKey, WebSetting>>>({});
  /** A value on its way (shown at once; dropped when the answer comes). */
  const [sending, setSending] = useState<Partial<Record<WebSettingKey, WebSettingValue>>>({});
  const [errors, setErrors] = useState<Partial<Record<WebSettingKey, string>>>({});
  const [confirm, setConfirm] = useState<{ setting: WebSetting; value: WebSettingValue } | null>(null);
  const [lastConfirm, setLastConfirm] = useState<WebSetting | null>(null);
  useEffect(() => { setSaved({}); }, [resource]);
  const view = resource.state === "ready" ? resource.value : undefined;
  if (resource.state === "loading" || !view) return null;
  if (!view.ok) return <p className={cn(meta, "mb-4")} role="alert">{t("settings.error.config_unreadable")}</p>;
  const settings = ORDER.map((key) => saved[key] ?? view.settings.find((s) => s.key === key)).filter((s): s is WebSetting => !!s);
  const writable = !!mutator.bootstrap && mutator.live;
  const name = (key: WebSettingKey) => t(`settings.key.${key}` as "settings.key.model");

  const send = async (setting: WebSetting, value: WebSettingValue) => {
    if (!mutator.bootstrap) return;
    setErrors((e) => ({ ...e, [setting.key]: undefined }));
    setSending((s) => ({ ...s, [setting.key]: value }));
    try {
      const result = await mutate<WebSettingSaveResult>(`/settings/${setting.key}`, "PATCH", { value, from: setting.value, confirm: true }, mutator.bootstrap, mutator.refresh);
      if (result.ok) setSaved((s) => ({ ...s, [setting.key]: result.setting }));
      else {
        if (result.error === "changed") setSaved((s) => ({ ...s, [setting.key]: result.setting }));
        setErrors((e) => ({ ...e, [setting.key]: result.error }));
      }
    } catch (err) {
      setErrors((e) => ({ ...e, [setting.key]: err instanceof ApiError ? err.code : "other" }));
    } finally { setSending((s) => { const next = { ...s }; delete next[setting.key]; return next; }); }
  };
  const change = (setting: WebSetting, value: WebSettingValue) => {
    if (value === setting.value) return;
    if (setting.apply === "restart") { setLastConfirm(setting); setConfirm({ setting, value }); }
    else void send(setting, value);
  };
  const shownConfirm = confirm?.setting ?? lastConfirm;

  return <>
    {(settings.some((s) => s.pending) || restarting) && <McpRestartNotice mutator={mutator} started={restarting} onRestarted={onRestarted} notice={t("settings.restartNotice")} />}
    <section className={cn(card, "mb-4 px-5 pt-3.5 pb-1")} aria-labelledby="settings-heading">
      <h2 id="settings-heading" className="m-0 mb-1 text-[14px] font-medium">{t("settings.heading")}</h2>
      <ul className="m-0 list-none divide-y p-0">{settings.map((setting) => {
        const value = Object.hasOwn(sending, setting.key) ? sending[setting.key]! : setting.value;
        const error = errors[setting.key];
        const locked = !writable || !!setting.env || Object.hasOwn(sending, setting.key);
        const labelId = `setting-${setting.key}`;
        return <li key={setting.key} data-setting={setting.key} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
          <div className="min-w-0">
            <span id={labelId} className="text-[13px]">{name(setting.key)}</span>
            {setting.env ? <p className={cn(meta, "m-0 mt-0.5")}>{t("settings.setBy", { env: setting.env })}</p>
              : setting.pending ? <p className={cn(meta, "m-0 mt-0.5")}>{t("settings.afterRestart")}</p> : null}
            {error && <p role="alert" className={cn(meta, "m-0 mt-0.5 text-destructive")}>{t(`settings.error.${ERRORS.has(error) ? error : "other"}` as "settings.error.other")}</p>}
          </div>
          <Control setting={setting} value={value} labelId={labelId} disabled={locked} onChange={(next) => change(setting, next)} />
        </li>;
      })}</ul>
    </section>
    <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{shownConfirm ? t("settings.confirm.title", { name: name(shownConfirm.key) }) : null}</AlertDialogTitle>
          <AlertDialogDescription>{t("settings.confirm.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:action.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (confirm) void send(confirm.setting, confirm.value); setConfirm(null); }}>{t("settings.confirm.action")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

function Control({ setting, value, labelId, disabled, onChange }: { setting: WebSetting; value: WebSettingValue; labelId: string; disabled: boolean; onChange: (value: WebSettingValue) => void }) {
  if (typeof setting.value === "boolean") {
    return <Switch checked={value === true} disabled={disabled} aria-labelledby={labelId} onCheckedChange={(checked) => onChange(checked)} />;
  }
  if (setting.options) return <Picker setting={setting} value={value} labelId={labelId} disabled={disabled} onChange={onChange} />;
  return <TextSetting value={value} labelId={labelId} disabled={disabled} onChange={onChange} />;
}

function useOptionLabel() {
  const { t } = useTranslation("study");
  return (setting: WebSetting, value: WebSettingValue): string => {
    if (value === null) return t("settings.option.unset");
    const listed = setting.options?.find((o) => o.value === value);
    if (listed?.label) return listed.label;
    const key = OPTION_KEY[String(value)] ?? String(value);
    return t(`settings.option.${key}` as "settings.option.unset", { defaultValue: String(value) });
  };
}

/** A list to pick from, as the voice language picks: non-modal (a modal menu's inline style is blocked by the CSP). */
function Picker({ setting, value, labelId, disabled, onChange }: { setting: WebSetting; value: WebSettingValue; labelId: string; disabled: boolean; onChange: (value: WebSettingValue) => void }) {
  const label = useOptionLabel();
  const valueId = useId();
  const options: WebSettingValue[] = [...(UNSET_FIRST.has(setting.key) ? [null] : []), ...setting.options!.map((o) => o.value)];
  // A value the list does not have (a model id typed by hand) is still shown, and kept.
  if (!options.includes(value)) options.unshift(value);
  const NULL = "\u0000";
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild disabled={disabled}>
      <Button variant="outline" aria-labelledby={`${labelId} ${valueId}`} disabled={disabled}
        className="h-9 min-w-40 justify-between gap-2 rounded-lg bg-card px-3 text-[13px] font-normal shadow-xs hover:bg-accent max-phone:h-10">
        <span id={valueId} className="truncate">{label(setting, value)}</span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-80 min-w-(--radix-dropdown-menu-trigger-width) overflow-y-auto rounded-xl p-1">
      <DropdownMenuRadioGroup value={value === null ? NULL : String(value)} onValueChange={(next) => onChange(next === NULL ? null : next)}>
        {options.map((option) => <DropdownMenuRadioItem key={String(option)} value={option === null ? NULL : String(option)} className="rounded-lg py-2 text-[13px]">{label(setting, option)}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** A line of text, saved with Enter or its Save button (Esc puts back what is saved); empty is "not set". */
function TextSetting({ value, labelId, disabled, onChange }: { value: WebSettingValue; labelId: string; disabled: boolean; onChange: (value: WebSettingValue) => void }) {
  const { t } = useTranslation("study");
  const saved = typeof value === "string" ? value : "";
  const [draft, setDraft] = useState(saved);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { setDraft(saved); }, [saved]);
  const dirty = draft.trim() !== saved;
  const save = () => { if (dirty) onChange(draft.trim() || null); };
  let action: ReactNode = null;
  if (dirty) action = <Button size="sm" className="h-9 rounded-lg px-3 text-[13px] max-phone:h-10" disabled={disabled} onClick={save}>{t("settings.save")}</Button>;
  return <span className="flex items-center gap-2">
    <Input ref={input} value={draft} maxLength={80} disabled={disabled} aria-labelledby={labelId} placeholder={t("settings.cityPlaceholder")} autoComplete="off"
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); save(); } else if (event.key === "Escape" && dirty) { event.preventDefault(); setDraft(saved); } }}
      className="h-9 w-44 rounded-lg text-[13px] md:text-[13px] max-phone:h-10" />
    {action}
  </span>;
}
