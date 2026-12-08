import { useRef } from "react";
import { ChevronsUpDown, Globe } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LOCALES, localeName, useLocaleChoice, useTranslation, type Locale } from "./i18n/index.js";
import { cn } from "@/lib/utils";
import { card, meta } from "./study-ui.js";

/**
 * The UI language for this browser, in the Study's Config tab (the page's
 * settings): Default follows config `locale`, else the browser's language;
 * a pick is kept in this browser only.
 */
export function LanguageSetting() {
  const { t } = useTranslation();
  const [choice, setChoice] = useLocaleChoice();
  const pickedByPointer = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const currentLabel = choice ? localeName(choice) : t("language.default");
  return <Card className={cn(card, "mb-4")} aria-labelledby="language-heading">
    <CardHeader className="items-center gap-x-6 gap-y-2 pb-4 max-phone:grid-cols-1">
      <div className="min-w-0">
        <CardTitle id="language-heading" className="text-[14px]">{t("language.heading")}</CardTitle>
        <CardDescription className={cn(meta, "mt-1 mb-0")}>{t("language.note")}</CardDescription>
      </div>
      <CardAction className="self-center max-phone:col-start-1 max-phone:row-start-auto max-phone:mt-1 max-phone:justify-self-start">
        {/* Non-modal: modal Radix menus/selects inject an inline <style> blocked by CSP. */}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button ref={trigger} id="language-picker" variant="outline" aria-labelledby="language-heading language-value"
              className="h-9 min-w-36 justify-between gap-2 rounded-lg bg-card px-3 text-[13px] font-normal shadow-xs hover:bg-accent max-phone:h-10">
              <span id="language-value" className="flex min-w-0 items-center gap-2">
                <Globe className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">{currentLabel}</span>
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-(--radix-dropdown-menu-trigger-width) rounded-xl p-1"
            onPointerDown={() => { pickedByPointer.current = true; }}
            onKeyDown={() => { pickedByPointer.current = false; }}
            onCloseAutoFocus={(event) => {
              if (pickedByPointer.current) { event.preventDefault(); trigger.current?.focus({ focusVisible: false } as FocusOptions); }
              pickedByPointer.current = false;
            }}>
            <DropdownMenuRadioGroup value={choice ?? "default"} onValueChange={(value) => setChoice(value === "default" ? null : value as Locale)}>
              <DropdownMenuRadioItem value="default" className="rounded-lg py-2 text-[13px]">{t("language.default")}</DropdownMenuRadioItem>
              {LOCALES.map((locale) => <DropdownMenuRadioItem key={locale} value={locale} className="rounded-lg py-2 text-[13px]">{localeName(locale)}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </CardAction>
    </CardHeader>
  </Card>;
}
