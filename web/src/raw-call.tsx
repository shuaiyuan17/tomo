import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { ToolSection } from "@/components/ai/tool";
import { CopyButton } from "./code-block.js";
import { useTranslation } from "./i18n/index.js";
import { callDuration, type ToolRow } from "./subagent.js";

/** The data behind `{}`: each call as the server sends it. */

function RawCall({ row }: { row: ToolRow }) {
  const { t } = useTranslation(["activity", "chat"]);
  // Without the clipboard (not a secure context, or denied): a selected box to copy by hand.
  const [manual, setManual] = useState(false);
  const manualBox = useRef<HTMLTextAreaElement>(null);
  // Once, not on every re-render (a running card's clock).
  useEffect(() => { if (manual) { manualBox.current?.focus(); manualBox.current?.select(); } }, [manual]);
  const json = useMemo(
    () => JSON.stringify({ name: row.name, id: row.toolUseId, input: row.input, output: row.result?.output, isError: row.result?.isError ?? false }, null, 2),
    [row.name, row.toolUseId, row.input, row.result?.output, row.result?.isError],
  );
  const took = callDuration(row);
  return <div className="space-y-2.5">
    <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
      <span className="min-w-0 truncate">{row.name}</span><span aria-hidden="true">·</span>
      <span title={row.toolUseId} className="min-w-0 max-w-[14ch] truncate select-all">{row.toolUseId}</span>
      {took && <span className="shrink-0">· {took}</span>}
      {/* Labelled, so the header does not read as two more of INPUT / OUTPUT's icon-only copy buttons. */}
      <span className="ml-auto flex shrink-0 items-center"><CopyButton value={json} fallback={() => setManual(true)} label={t("card.copyJson")} text={t("card.copyJson")} /></span>
    </div>
    {manual && <textarea readOnly value={json} rows={6} aria-label={t("card.copyJson")} ref={manualBox}
      className="block w-full resize-y rounded-md border bg-background p-2 font-mono text-[11px] text-foreground" />}
    {row.input && <ToolSection label={t("chat:trace.input")} text={row.input} truncated={row.inputTruncated} />}
    {row.result && <ToolSection label={row.result.isError ? t("chat:trace.error") : t("chat:trace.output")} text={row.result.output} truncated={row.result.truncated} error={row.result.isError} />}
  </div>;
}

export function RawPanel({ rows, framed = false }: { rows: readonly ToolRow[]; /** Inside a request's card. */ framed?: boolean }) {
  const { t } = useTranslation("activity");
  return <div data-slot="activity-raw" className={cn("space-y-3", framed ? "border-t bg-foreground/[0.02] px-3.5 py-3" : "pt-2.5")}>
    {rows.map((row) => <RawCall key={row.id} row={row} />)}
    <p className="m-0 font-mono text-[10.5px] text-muted-foreground">{t("card.rawNote")}</p>
  </div>;
}
