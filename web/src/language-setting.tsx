import { useRef } from "react";
import { ChevronsUpDown, Globe } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { LOCALES, localeName, useLocaleChoice, useTranslation, type Locale } from "./i18n/index.js";
import { cn } from "@/lib/utils";
import { selectField, SettingRow } from "./study-form.js";

/**
 * The UI language for this browser, a row of the Study's Config page (the
 * page's own settings): Default follows config `locale`, else the browser's
 * language; a pick is kept in this browser only.
 */
export function LanguageSetting() {
  const { t } = useTranslation();
  const [choice, setChoice] = useLocaleChoice();
  const pickedByPointer = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const currentLabel = choice ? localeName(choice) : t("language.default");
  return <SettingRow data-setting="language" name={t("language.heading")} nameId="language-heading" hint={t("language.note")} control={
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} id="language-picker" variant="outline" aria-labelledby="language-heading language-value" className={cn(selectField, "min-w-40")}>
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
    </DropdownMenu>} />;
}
