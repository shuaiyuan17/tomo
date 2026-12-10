/*!
 * Adapted from AI Elements `tool.tsx` (https://github.com/vercel/ai-elements),
 * Copyright 2023 Vercel, Inc., licensed under the Apache License, Version 2.0
 * (http://www.apache.org/licenses/LICENSE-2.0; full text in web/public/THIRD_PARTY_LICENSES.txt, shipped as dist/web-assets/THIRD_PARTY_LICENSES.txt).
 * Modified for tomo.
 * Changes: only the input/output section is kept — the row itself is a
 * Trace line (components/ui/trace.tsx, tool-calls.tsx); no `ai` SDK types or
 * runtime (rows come from our own transcript reader); plain <pre> instead of
 * the Shiki CodeBlock (Shiki emits inline style attributes our CSP refuses);
 * capped "Show more"; paper-palette styling.
 */
import { useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { preview } from "../../subagent.js";
import { useTranslation } from "../../i18n/index.js";
import { CopyButton, selectContents } from "../../code-block.js";

/** A labelled, scrollable block of text with a capped "Show more" and a copy button (the whole text, not only what is shown). */
export function ToolSection({ label, text, copy, truncated, error }:
  { label: string; text: string; /** What Copy copies, when the text shown is a shortened form of it. */ copy?: string; truncated?: boolean; error?: boolean }) {
  const { t } = useTranslation(["chat", "tasks"]);
  const [expanded, setExpanded] = useState(false);
  const long = preview(text, false).more;
  const shown = preview(text, expanded).text;
  const pre = useRef<HTMLPreElement>(null);
  const raw = useRef<HTMLPreElement>(null);
  // Without the async clipboard: select (and try to copy) the real value, never the shortened text on screen.
  const fallback = () => {
    setExpanded(true);
    requestAnimationFrame(() => {
      if (copy === undefined || copy === text) { selectContents(pre.current); return; }
      selectContents(raw.current);
      try { document.execCommand("copy"); } catch { /* the selection stays for the reader to copy */ }
    });
  };
  return <div className="space-y-1">
    <div className="flex items-center justify-between gap-2">
      <p className="m-0 font-mono text-[11px] tracking-[0.12em] text-muted-foreground uppercase">{label}</p>
      {text && <CopyButton value={copy ?? text} fallback={fallback}
        label={t("trace.copySection", { label })} />}
    </div>
    <pre ref={pre} className={cn("m-0 max-h-72 overflow-auto rounded-lg px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]",
      error ? "bg-destructive/10 text-destructive" : "bg-muted/70 text-foreground")}>{shown || t("trace.empty")}</pre>
    {copy !== undefined && copy !== text && <pre ref={raw} data-copy-source aria-hidden="true" className="sr-only">{copy}</pre>}
    {(long || truncated) && <p className="m-0 flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
      {long && <button type="button" className="rounded px-1 underline-offset-2 hover:text-foreground hover:underline" onClick={() => setExpanded((v) => !v)}>{expanded ? t("tasks:brief.less") : t("tasks:brief.more")}</button>}
      {truncated && (expanded || !long) && <span>{t("trace.truncated")}</span>}
    </p>}
  </div>;
}
