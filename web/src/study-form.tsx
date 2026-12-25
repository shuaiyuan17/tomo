import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { McpRestartNotice } from "./study-mcp.js";
import { meta } from "./study-ui.js";

/**
 * What the Study's settings pages (Config, Groups) share. A setting is one row of a list: its name and at most
 * one line about it at the left, its control at the right, a hairline between the rows of one list. A field
 * (something to type in or pick from) keeps its 1px line; a state is a small chip with no edge.
 */

/** A list of settings, inset by the page's gutter: its hairlines run from where the words start to where the controls end. */
export const settingList = "mx-3 my-0 list-none divide-y p-0";
export const settingName = "m-0 text-[14px] leading-5";
export const settingHint = cn(meta, "m-0 mt-0.5");
/** A field that opens a list to pick from: on a `Button variant="outline"`. */
export const selectField = "h-8 justify-between gap-2 rounded-lg bg-card px-2.5 text-[13px] font-normal shadow-none hover:bg-accent max-phone:h-10 pointer-coarse:h-9 dark:bg-card dark:hover:bg-accent";
/** A field to type in: on an `Input`. */
export const textField = "h-8 rounded-lg bg-card px-2.5 text-[13px] shadow-none md:text-[13px] max-phone:h-10 max-phone:text-[16px] pointer-coarse:h-9 dark:bg-card";
/** A small filled button beside a field or in a strip. */
export const smallButton = "h-8 rounded-lg px-3 text-[13px] max-phone:h-10 pointer-coarse:h-9";

const CHIP = { quiet: "bg-foreground/[0.07] text-muted-foreground", warn: "bg-warn/[0.13] text-warn", bad: "bg-destructive/[0.1] text-destructive" } as const;
export type ChipTone = keyof typeof CHIP;
/** A state in a word or two. */
export function Chip({ tone = "quiet", className, ...props }: { tone?: ChipTone } & ComponentProps<"span">) {
  return <span {...props} className={cn("inline-block shrink-0 rounded-md px-1.5 text-[11.5px] leading-5 font-medium whitespace-nowrap", CHIP[tone], className)} />;
}

/** An action said within a line of text (a way out of a problem): in the line's own colour. */
export const lineAction = "cursor-pointer rounded-sm border-0 bg-transparent p-0 font-medium text-current underline decoration-current/40 underline-offset-[3px] outline-none hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring/60 max-phone:py-1.5";

/** What opens and closes a fold: a chevron (`foldChevron`) and a name. On a `CollapsibleTrigger` with `group`. */
export const foldTrigger = "group flex cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent text-left text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-offset-0";
export const foldChevron = "-ml-0.5 size-3 shrink-0 transition-transform group-data-[state=open]:rotate-90";

/** One setting of a `settingList`. `children` go under its name and hint (a pending mark, a refusal). */
export function SettingRow({ name, nameId, hint, hintId, mark, control, children, className, ...props }: {
  name: ReactNode; nameId: string; hint?: ReactNode; hintId?: string; /** A state beside the name. */ mark?: ReactNode; control: ReactNode;
} & Omit<ComponentProps<"li">, "children"> & { children?: ReactNode }) {
  return <li {...props} className={cn("flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3 first:pt-2", className)}>
    <div className="min-w-0 flex-1 basis-52">
      <p className={cn(settingName, "flex flex-wrap items-center gap-x-2 gap-y-0.5")}><span id={nameId}>{name}</span>{mark}</p>
      {hint && <p id={hintId} className={settingHint}>{hint}</p>}
      {children}
    </div>
    <div className="flex max-w-full shrink-0 items-center">{control}</div>
  </li>;
}

/**
 * The offer to restart, as one strip of fill with its button. The notice is the MCP page's (it holds the
 * confirmation and the restart itself); here it stands without an edge or a shadow, its text at the gutter.
 */
export function RestartStrip({ className, ...props }: ComponentProps<typeof McpRestartNotice> & { className?: string }) {
  return <div className={cn("*:data-[slot=alert]:mb-0 *:data-[slot=alert]:border-0 *:data-[slot=alert]:bg-block *:data-[slot=alert]:px-3 *:data-[slot=alert]:py-2.5 *:data-[slot=alert]:shadow-none", className)}>
    <McpRestartNotice {...props} />
  </div>;
}
