import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./agent-mocks.js";
import { transcriptFileStem } from "../../src/sessions/transcript-names.js";
import { INTERRUPTED_NOTE_MARKER } from "../../src/agent/pending-notes-queue.js";
import type { DiskState, IngressHarness, Msg, TraceEvent, TurnRecord } from "./ingress-harness.js";

/**
 * The invariants of docs/ingress-recovery-invariants.md, checked over one
 * run's whole trace (`IngressHarness`): what every world did, what the CLIs
 * took, what reached a person, and what is on disk at the end. Each
 * violation is a stable code, `<code>:<message id>` (or a key or turn), so a
 * test names the codes it allows (a pinned finding) and fails on any other.
 *
 * A message is TAKEN by a CLI turn when the turn's prompt carries its text
 * outside a harness envelope (`<tomo-event …>`: the interrupted-turn note
 * quotes a message, which is telling the session about it, not running it).
 */

export interface RunFacts {
  sent: readonly Msg[];
  turns: readonly TurnRecord[];
  trace: readonly TraceEvent[];
  disk: DiskState;
  divergence: readonly string[];
  rejections: readonly unknown[];
}

export function factsOf(h: IngressHarness): RunFacts {
  return { sent: h.sent, turns: h.turns(), trace: h.trace, disk: h.disk(), divergence: h.divergence, rejections: h.liveRejections() };
}

export interface CheckOptions {
  /** The last world is alive and quiesced: an open inbox row now is stuck. */
  final?: boolean;
}

const ENVELOPE = /<tomo-event\b[\s\S]*?<\/tomo-event>/g;

/** The prompt with every harness envelope cut out: what people wrote, framed. */
const outsideEnvelopes = (prompt: string): string => prompt.replace(ENVELOPE, "");

/** The turns that took `m`, with where in their prompt its text first appears. */
export function takesOf(turns: readonly TurnRecord[], m: Pick<Msg, "text">): Array<{ turn: TurnRecord; at: number }> {
  const out: Array<{ turn: TurnRecord; at: number }> = [];
  for (const turn of turns) {
    const joined = turn.prompts.map(outsideEnvelopes).join("\n");
    const at = joined.indexOf(m.text);
    if (at >= 0) out.push({ turn, at });
  }
  return out;
}

/** The turns whose prompt quoted `m` inside an envelope only (the interrupted-turn note). */
function toldIn(turns: readonly TurnRecord[], m: Pick<Msg, "text">): TurnRecord[] {
  return turns.filter((t) => t.prompts.some((p) => p.includes(m.text) && !outsideEnvelopes(p).includes(m.text)));
}

/** May `turn` read `m`: on its session and, for the owner's own message, on the owner's full prompt (a summoned group's turn on the owner's session is not). */
function mayRead(turn: TurnRecord, m: Pick<Msg, "key" | "isGroup">): boolean {
  if (turn.key !== m.key) return false;
  return m.isGroup === true || !(turn.systemPrompt.includes(SHARED_PROMPT_MARK) || turn.systemPrompt.includes(GROUP_PROMPT_MARK));
}

/**
 * The user lines a `[not processed …]` marker answers: each marker closes the
 * latest user line before it that no reply or marker closed yet
 * (`recordInboundItems` writes a message's line and its marker together, or
 * the markers of lines already written in one block).
 */
function markedUnprocessed(lines: ReadonlyArray<{ role: string; content: string }>): Set<number> {
  const marked = new Set<number>();
  let open: number[] = [];
  lines.forEach((l, i) => {
    if (l.role === "user") open.push(i);
    else if (l.role === "assistant" && l.content.startsWith("[not processed")) {
      const u = open.pop();
      if (u !== undefined) marked.add(u);
    } else if (l.role === "assistant") open = [];
  });
  return marked;
}

/** A CLI's own death (R1's retry follows), as opposed to its process's: those turns were frozen, ending undefined. */
const CLI_DIED = new Set(["exit", "throws", "end"]);

const REPLAY_NOTE = "being answered late";
const INTERRUPTED = /<tomo-event type="inbox" name="interrupted"[\s\S]*?<\/tomo-event>/g;

/** The text a turn's reply carries of its own: the scripted reply is `re:<prompt>`, and the prompt's last line is its first message's. */
function replyDelivered(delivered: ReadonlyArray<{ world: number; text: string }>, turn: TurnRecord): boolean {
  const own = outsideEnvelopes(turn.prompts[0] ?? "").trim().split("\n").at(-1) ?? "";
  return own !== "" && delivered.some((d) => d.world === turn.world && d.text.includes("re:") && d.text.includes(own));
}

/** A delivery that is a reply to a turn `m` started (`re:<prompt>`, with its text outside the prompt's envelopes). */
const isReplyTo = (text: string, m: Pick<Msg, "text">): boolean => text.startsWith("re:") && outsideEnvelopes(text).includes(m.text);

/**
 * A delivery that is the reply of a turn that read `m` in an interrupted note
 * (the wake turn after a restart): its `re:<prompt>` carries the note. The
 * reply answers `m`, so it goes where `m`'s reply would. A harness warning
 * may come first (the note's envelope reads as a forged marker).
 */
const answersNoteOf = (text: string, m: Pick<Msg, "text">): boolean =>
  /(^|\n)re:/.test(text) && (text.match(INTERRUPTED) ?? []).some((note) => note.includes(m.text));

/**
 * Every interrupted note quoting `m` in `text` warned that `m` may already be answered: the record showed something
 * sent after it, a reply to it had been going out (its inbox row marked before the send, or a block recorded of
 * unknown fate), or the note was read before (INTERRUPTED_NOTE_MARKER).
 */
const warnedAnswered = (text: string, m: Pick<Msg, "text">): boolean =>
  [...text.matchAll(INTERRUPTED)].filter((n) => n[0].includes(m.text))
    .every((n) => n[0].includes("its record showed something sent") || n[0].includes("a reply to it had been going out")
      || text.slice(0, n.index).endsWith(`${INTERRUPTED_NOTE_MARKER}\n`));

/** Every interrupted-turn note quoting `m`: read by a turn that completed, or still on disk, with the session it is for. */
export function interruptedNotesOf(f: Pick<RunFacts, "turns" | "disk">, m: Pick<Msg, "text">): Array<{ key: string; note: string; turn?: TurnRecord }> {
  return [
    ...f.turns.filter((t) => t.end === "result").flatMap((turn) => turn.prompts.flatMap((p) => (p.match(INTERRUPTED) ?? []).map((note) => ({ key: turn.key, note, turn })))),
    ...f.disk.notes.flatMap((n) => (n.note.match(INTERRUPTED) ?? []).map((note) => ({ key: n.key, note }))),
  ].filter((n) => n.note.includes(m.text));
}

export function checkIngress(f: RunFacts, opts: CheckOptions = {}): string[] {
  const found = new Set<string>();
  const add = (code: string) => { found.add(code); };
  const msgs = [...new Map(f.sent.map((m) => [m.id, m])).values()];
  const delivered = f.trace.filter((e): e is Extract<TraceEvent, { type: "deliver" }> => e.type === "deliver");
  const sendFailed = new Set(f.trace.flatMap((e) => (e.type === "fault" && /:send\(/.test(e.point) ? [e.world] : [])));
  const cancels = f.trace.filter((e): e is Extract<TraceEvent, { type: "ownerCancel" }> => e.type === "ownerCancel");
  const killed = new Set(f.trace.flatMap((e) => (e.type === "kill" ? [e.world] : [])));
  const ownerChats = new Set(msgs.filter((m) => !m.stranger && !m.isGroup).map((m) => m.chatId));

  for (const m of msgs) {
    const takes = takesOf(f.turns, m);
    if (m.stranger) {
      // IR5: nothing of a refused sender is stored, recorded or run.
      const stored = f.disk.rows.some((r) => r.msgId === m.id)
        || [...f.disk.transcripts.values()].some((lines) => lines.some((l) => l.content.includes(m.text)))
        || f.disk.notes.some((n) => n.note.includes(m.text))
        || f.turns.some((t) => t.prompts.some((p) => p.includes(m.text)));
      if (stored) add(`stored-unadmitted:${m.id}`);
      continue;
    }

    // IR1 (at least once): answered, told to its session, recorded as not
    // processed, or the owner cancelled it.
    // A reply whose delivery failed is the delivery policy's (docs/turn-dispatch-invariants.md), not ingress's.
    const answeredBy = takes.filter((t) => t.turn.end === "result" && (replyDelivered(delivered, t.turn) || sendFailed.has(t.turn.world)));
    const answered = answeredBy.length > 0;
    // Told: a turn on its own session and audience read it in a note and completed. "Told" is
    // delivery to the model, not an answer to the person.
    const toldTurns = toldIn(f.turns, m).filter((t) => t.end === "result");
    const told = toldTurns.some((t) => mayRead(t, m));
    // Told only in a note still waiting on disk: no turn has read it, so nobody has answered or been asked to.
    const waiting = !told && f.disk.notes.some((n) => n.key === m.key && n.note.includes(m.text));
    const lines = f.disk.transcripts.get(transcriptFileStem(m.key)) ?? [];
    const marked = markedUnprocessed(lines);
    const recordedUnprocessed = lines.some((l, i) => l.role === "user" && l.content.includes(m.text) && marked.has(i));
    // Stop, /new and /rewind account for what was open on the key when the owner sent them, nothing later.
    const cancelled = cancels.some((c) => c.ids.includes(m.id));
    if (!answered && !told && !recordedUnprocessed && !cancelled) add(`${waiting ? "waiting" : "lost"}:${m.id}`);

    // Its words reach only its own session and audience: as a message, or quoted in a note.
    if (toldTurns.some((t) => !mayRead(t, m)) || f.disk.notes.some((n) => n.key !== m.key && n.note.includes(m.text))) add(`told-elsewhere:${m.id}`);

    // A message is told as interrupted once: in a note a completed turn read, or one still waiting.
    const interruptedNotes = interruptedNotesOf(f, m);
    if (interruptedNotes.length > 1) add(`told-twice:${m.id}`);
    // Told as cut short although its reply reached the person, by a process that was not killed
    // (a kill between the reply and the done mark cannot know; a clean stop can).
    if (interruptedNotes.length > 0 && answeredBy.some((t) => !killed.has(t.turn.world))) add(`told-answered:${m.id}`);

    // Its reply reaches its own chat (the owner's: any of their chats), once per turn that answered it.
    const replies = delivered.filter((d) => isReplyTo(d.text, m));
    const misplaced = (d: { chatId: string }) => (m.isGroup ? d.chatId !== m.chatId : !ownerChats.has(d.chatId));
    if (replies.some(misplaced) || delivered.some((d) => answersNoteOf(d.text, m) && misplaced(d))) add(`misdelivered:${m.id}`);
    const starters = takes.filter((t) => outsideEnvelopes(t.turn.prompts[0] ?? "").includes(m.text)).length;
    // The answer of a turn that read it in a note (a wake's) is an answer too: after an earlier
    // answer it is a second one, unless the note warned the model it may already be answered (the
    // record showed something sent, or the note was read before); whether the model then holds
    // back is not modelled, the scripted reply always answers.
    const answers = delivered.filter((d) => isReplyTo(d.text, m) || answersNoteOf(d.text, m));
    const blindAgain = answers.slice(1).some((d) => !isReplyTo(d.text, m) && !warnedAnswered(d.text, m));
    if (replies.length > Math.max(starters, 1) || blindAgain) add(`delivered-twice:${m.id}`);

    // IR1 (at most once): one turn takes it, or a second only after a CLI died under the first (R1).
    if (takes.length > 1) {
      const earlier = takes.slice(0, -1);
      const retried = earlier.every((t) => CLI_DIED.has(t.turn.end ?? "") && t.turn.world === takes.at(-1)!.turn.world);
      if (!retried) add(`${new Set(takes.map((t) => t.turn.world)).size > 1 ? "rerun" : "twice"}:${m.id}`);
    }

    // The transcript records the message once.
    if (lines.filter((l) => l.role === "user" && l.content.includes(m.text)).length > 1) add(`transcript-twice:${m.id}`);

    // IR6: it runs on the session it was admitted to, and a group's message on the group's prompt.
    for (const { turn } of takes) {
      if (turn.key !== m.key) add(`audience:${m.id}`);
      else if (m.isGroup && !turn.systemPrompt.includes(m.key === "dm:owner" ? SHARED_PROMPT_MARK : GROUP_PROMPT_MARK)) add(`audience-prompt:${m.id}`);
    }

    // IR2: the provider is told a message was taken only once it is durable (Telegram: or the owner was told it is not).
    for (const ack of f.trace) {
      if (ack.type !== "ack" || ack.id !== m.id || ack.durable) continue;
      if (m.channel === "imessage") add(`acked-undurable:${m.id}`);
      else if (!delivered.some((d) => /could not save/i.test(d.text))) add(`acked-undurable-untold:${m.id}`);
    }
  }

  // IR3: per key, messages reach the model in the order they arrived.
  const byKey = new Map<string, Msg[]>();
  for (const m of msgs) if (!m.stranger) byKey.set(m.key, [...(byKey.get(m.key) ?? []), m]);
  for (const list of byKey.values()) {
    const first = list.map((m) => ({ m, t: takesOf(f.turns, m)[0] }));
    for (let a = 0; a < first.length; a++) for (let b = a + 1; b < first.length; b++) {
      const x = first[a]!;
      const y = first[b]!;
      if (!x.t || !y.t) continue;
      if (y.t.turn.n < x.t.turn.n || (y.t.turn.n === x.t.turn.n && y.t.at < x.t.at)) add(`order:${x.m.id}:${y.m.id}`);
    }
  }

  // IR7: messages one prompt carried (a batch) share their row's state at the next start: one transaction moves them.
  for (const turn of f.turns) {
    const boot = f.trace.find((e): e is Extract<TraceEvent, { type: "boot" }> => e.type === "boot" && e.world > turn.world);
    if (!boot) continue;
    const status = new Map(boot.rows);
    for (const prompt of turn.prompts) {
      const together = msgs.filter((m) => !m.stranger && outsideEnvelopes(prompt).includes(m.text));
      if (together.length < 2) continue;
      if (new Set(together.map((m) => status.get(m.id) ?? "none")).size > 1) add(`split:${together.map((m) => m.id).join("+")}`);
    }
  }

  // IR4: no row is left open once recovery has run and the world is idle.
  if (opts.final) for (const r of f.disk.rows) if (r.status !== "done") add(`stuck:${r.msgId}:${r.status}`);

  // The "answered late" note rides the turn of a replayed message, not another one.
  const replayedBy = new Map<number, Set<string>>();
  for (const e of f.trace) if (e.type === "boot") replayedBy.set(e.world, new Set(e.replayed));
  for (const turn of f.turns) {
    if (!turn.prompts.some((p) => p.includes(REPLAY_NOTE))) continue;
    const replayed = replayedBy.get(turn.world) ?? new Set();
    const own = msgs.filter((m) => takesOf([turn], m).length > 0);
    if (!own.some((m) => replayed.has(m.id))) add(`late-note-misplaced:${own.map((m) => m.id).join("+") || `turn${turn.n}`}`);
  }
  // Each "answered late" note is read by its replayed message's turn: one still waiting once all is idle is on the wrong session.
  if (opts.final) for (const n of f.disk.notes) if (n.note.includes(REPLAY_NOTE)) add(`late-note-left:${n.key}`);

  for (const d of f.divergence) add(`nondeterministic:${d}`);
  for (const r of f.rejections) add(`unhandled:${String((r as Error)?.message ?? r).slice(0, 60)}`);
  return [...found].sort();
}
