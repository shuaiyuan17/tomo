import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { ChevronsUpDown, Mic } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { WebVoiceSettings } from "../../src/web/protocol.js";
import { ApiError, mutate } from "./api.js";
import { useTranslation } from "./i18n/index.js";
import { cn } from "@/lib/utils";
import { useResource } from "./study-data.js";
import { card, meta, type Mutator } from "./study-ui.js";

/** A locale's name in the page's language, with its code ("Chinese (China) · zh-CN"). */
export function voiceLocaleLabel(locale: string, uiLanguage: string): string {
  try {
    const name = new Intl.DisplayNames([uiLanguage], { type: "language", languageDisplay: "standard" }).of(locale);
    return name && name !== locale ? `${name} · ${locale}` : locale;
  } catch { return locale; }
}

/** What a refused pick says, by the server's code; a code it does not know (or no answer) is a failed save. */
function voiceErrorText(code: string, t: TFunction<"common">): string {
  switch (code) {
    case "speech_unavailable": return t("voice.error.speechUnavailable");
    case "speech_preparing": return t("voice.preparing");
    case "unsupported_language": return t("voice.error.unsupported");
    case "epoch_changed": return t("voice.error.restarted");
    default: return t("voice.error.unavailable");
  }
}

/** The card's note: why it cannot be picked (unreadable, being prepared, no on-device speech, offline), else what it does (also while it loads). */
function voiceNote(unreadable: boolean, loaded: boolean, preparing: boolean, available: boolean, live: boolean, t: TFunction<"common">): string {
  if (unreadable) return t("voice.unreadable");
  if (!loaded) return t("voice.note");
  if (preparing) return t("voice.preparing");
  if (!available) return t("voice.unavailable");
  return live ? t("voice.note") : t("voice.offline");
}

/** How soon a card whose speech helper is still being built asks again. */
const VOICE_PREPARING_RETRY_MS = 5_000;

/**
 * The voice message language (config `voice.language`), in the Study's Config
 * tab: voice messages are transcribed on this Mac in it, and a voice reply is
 * spoken in it. A pick is saved to config.json and used from the next voice
 * message on. Read-only when on-device speech is not available.
 */
export function VoiceSetting({ reload, mutator }: { reload: number; mutator: Mutator }) {
  const { t, i18n } = useTranslation();
  const [resource, refetch] = useResource<WebVoiceSettings>("/voice", reload);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pickedByPointer = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const view = resource.state === "ready" ? resource.value : undefined;
  // The first use builds the speech helper (can take minutes): ask again until it is ready.
  const preparing = view?.preparing === true;
  useEffect(() => {
    if (!preparing) return;
    const timer = setTimeout(refetch, VOICE_PREPARING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [preparing, refetch, view]);
  const locales = view?.locales ?? null;
  const options = locales && view && !locales.some((l) => l.toLowerCase() === view.language.toLowerCase()) ? [view.language, ...locales] : locales;
  const canPick = !!view && !!locales && mutator.live && !!mutator.bootstrap && !busy;
  const pick = async (language: string) => {
    if (!view || !mutator.bootstrap || language === view.language) return;
    setBusy(true); setError(null);
    try {
      await mutate<WebVoiceSettings>("/voice", "POST", { language, confirm: true }, mutator.bootstrap, mutator.refresh);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "unavailable";
      setError(code);
    } finally { setBusy(false); refetch(); }
  };
  const note = voiceNote(resource.state === "error", !!view, preparing, !!locales, mutator.live, t);
  return <Card className={cn(card, "mb-4")} aria-labelledby="voice-heading">
    <CardHeader className="items-center gap-x-6 gap-y-2 pb-4 max-phone:grid-cols-1">
      <div className="min-w-0">
        <CardTitle id="voice-heading" className="text-[14px]">{t("voice.heading")}</CardTitle>
        <CardDescription className={cn(meta, "mt-1 mb-0")}>{note}</CardDescription>
        {error && <p role="alert" className={cn(meta, "mt-1 mb-0 text-destructive")}>{voiceErrorText(error, t)}</p>}
      </div>
      <CardAction className="self-center max-phone:col-start-1 max-phone:row-start-auto max-phone:mt-1 max-phone:justify-self-start">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild disabled={!canPick}>
            <Button ref={trigger} id="voice-picker" variant="outline" aria-labelledby="voice-heading voice-value" disabled={!canPick}
              className="h-9 min-w-36 justify-between gap-2 rounded-lg bg-card px-3 text-[13px] font-normal shadow-xs hover:bg-accent max-phone:h-10">
              <span id="voice-value" className="flex min-w-0 items-center gap-2">
                <Mic className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">{view ? voiceLocaleLabel(view.language, i18n.language) : resource.state === "error" ? "—" : t("voice.loading")}</span>
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          {options && view && <DropdownMenuContent align="end" className="max-h-80 min-w-(--radix-dropdown-menu-trigger-width) overflow-y-auto rounded-xl p-1"
            onPointerDown={() => { pickedByPointer.current = true; }}
            onKeyDown={() => { pickedByPointer.current = false; }}
            onCloseAutoFocus={(event) => {
              if (pickedByPointer.current) { event.preventDefault(); trigger.current?.focus({ focusVisible: false } as FocusOptions); }
              pickedByPointer.current = false;
            }}>
            <DropdownMenuRadioGroup value={view.language} onValueChange={(value) => { void pick(value); }}>
              {options.map((locale) => <DropdownMenuRadioItem key={locale} value={locale} className="rounded-lg py-2 text-[13px]">{voiceLocaleLabel(locale, i18n.language)}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>}
        </DropdownMenu>
      </CardAction>
    </CardHeader>
  </Card>;
}
