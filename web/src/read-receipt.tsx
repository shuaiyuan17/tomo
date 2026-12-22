import { useState } from "react";
import { Check, CheckCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ReadReceipt } from "./pending.js";
import { i18n } from "./i18n/index.js";

/** Read receipt text, for the tooltip and assistive tech. */
export function readReceiptLabel(receipt: ReadReceipt, agent: string): string {
  return receipt === "read" ? i18n.t("chat:receipt.read", { agent }) : receipt === "sent" ? i18n.t("chat:pending.sent") : i18n.t("chat:pending.queued");
}

/**
 * The tick in the line under one of the owner's own bubbles: ✓ sent, ✓✓ read.
 * "Queued" is left to the line's badge. Hidden until the message is hovered or
 * focused; a touch screen, which has no hover, shows it where the line shows
 * anything else (`resting`). Hover shows the label as a tooltip, a tap inline.
 */
export function ReadReceiptMark({ receipt, agent, resting }: { receipt: ReadReceipt | undefined; agent: string; resting: boolean }) {
  const [shown, setShown] = useState(false);
  if (!receipt || receipt === "queued") return null;
  const label = readReceiptLabel(receipt, agent);
  const Icon = receipt === "read" ? CheckCheck : Check;
  return <button type="button" className={cn("read-receipt relative flex items-center rounded text-muted-foreground",
    "fade-0 transition-[--fade] group-hover/message:fade-100 group-focus-within/message:fade-100 motion-reduce:transition-none",
    resting && "[@media(hover:none)]:fade-100 pointer-coarse:fade-100",
    shown && "fade-100")} data-receipt={receipt} title={label} aria-label={label}
    onClick={() => setShown((v) => !v)} onBlur={() => setShown(false)}>
    {shown && <span className="absolute bottom-full right-0 mb-1 whitespace-nowrap rounded-md border bg-popover px-1.5 py-0.5 text-popover-foreground shadow-sm">{label}</span>}<Icon className="size-3.5" strokeWidth={2} aria-hidden="true" /></button>;
}
