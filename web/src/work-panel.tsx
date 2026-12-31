import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { i18n } from "./i18n/index.js";
import { SubagentView } from "./subagent-view.js";
import { foldIdOf, GroupRows, railKey, useRowFocusKept } from "./tasks-panel.js";
import { startedRows, type TaskWork } from "./tasks.js";
import { useOpenedTask } from "./use-opened-task.js";
import { useTaskControl } from "./use-task-control.js";
import { useWebSelector, type WebStore } from "./use-web.js";

/** What `ConversationWork` opens: the rows of what the conversation started, each opening in place to its transcript or output, Stop and "Move to background". */
export function WorkPanel({ store, work, onEmpty }: { store: WebStore; work: TaskWork; /** The last row left the list, and none is open. */ onEmpty: () => void }) {
  const tasks = useWebSelector(store, (s) => s.tasks);
  const control = useTaskControl(store);
  const { task, open } = useOpenedTask(tasks);
  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>({});
  const box = useRef<HTMLDivElement>(null);
  /** Where a row is now: its own button, else the fold it went into, else the first thing there is. */
  const findRow = (id: string) => {
    const button = (attribute: string, value: string) => box.current?.querySelector<HTMLElement>(`:not(.motion-exit) > button[${attribute}="${CSS.escape(value)}"]`);
    const fold = work.rows.find((row) => row.folded?.some((each) => railKey(each) === id));
    return button("data-rail-row", id) ?? (fold && button("data-rail-fold", foldIdOf(fold))) ?? box.current?.querySelector<HTMLElement>("button") ?? null;
  };
  useRowFocusKept(work.rows.map((row) => (row.folded ?? [row.task]).map(railKey).join("+")).join(" "), findRow);
  // The row or the Back that was pressed goes away with its page: the keyboard goes to the other's.
  const from = useRef<string | undefined>(undefined);
  const key = task && railKey(task);
  useLayoutEffect(() => {
    const row = from.current;
    from.current = key;
    if (row !== key) (key === undefined && row !== undefined ? findRow(row) : box.current?.querySelector<HTMLElement>("button"))?.focus();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only as one page takes the other's place
  }, [key]);
  const back = useCallback(() => open(undefined), [open]);
  const empty = !task && work.rows.length === 0;
  useEffect(() => { if (empty) onEmpty(); }, [empty, onEmpty]);
  const started = useMemo(() => (task ? startedRows(tasks, task, true) : []), [tasks, task]);
  const rows = { openFolds, setOpenFolds, onOpen: open };
  return <div ref={box} className="flex min-h-0 flex-1 flex-col">
    {task ? <SubagentView key={key} task={task} control={control} onBack={back} backLabel={i18n.t("tasks:subsession.work.back")}
      started={started.length > 0 ? <GroupRows scope={`started/${key}`} rows={started} {...rows} /> : undefined} />
      : <div className="min-h-0 overflow-y-auto"><GroupRows scope={`work/${work.rows[0]?.task.sessionId ?? ""}`} rows={work.rows} {...rows} /></div>}
  </div>;
}
