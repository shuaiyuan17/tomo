import { OWNER_KEY, groupMsg, ownerMsg, type IngressHarness } from "./ingress-harness.js";
import { send, step, type Scenario } from "./ingress-runner.js";
import { replyTo, scriptedSdk, type ScriptStep } from "./scripted-sdk.js";

/**
 * The scenarios the crash and fault enumerations run, each small enough that
 * every point is run (a few dozen), together covering every kind of point:
 * acceptance, the transcript entry and its mark, the acknowledgement, the
 * hand-off, a steer folded into a running turn, a batch, a group's message,
 * delivery, the done mark, a clean stop's mark and its replay.
 */

/** A turn held at `gate` before a tool round that folds in whatever waits in the CLI's queue, then a reply naming its prompt. */
export const heldTurn = (gate: string): ((prompt: string) => ScriptStep[]) => (prompt) => [
  { gate }, { tool: "Bash", id: "t1" }, { echo: true }, { toolResult: "ok", id: "t1" }, { text: replyTo(prompt) }, { result: "success" },
];

const release = (gate: string) => step(`release ${gate}`, () => { scriptedSdk.gates.release(gate); });

export const ONE_IMESSAGE: Scenario = {
  name: "one owner message over iMessage",
  steps: [send(ownerMsg("a1", "alpha question"))],
};

export const ONE_TELEGRAM: Scenario = {
  name: "one owner message over Telegram",
  steps: [send(ownerMsg("t1", "tango question", "telegram"))],
};

/** The second message arrives while the first one's turn runs, and the CLI folds it in at the tool round (a steer). */
export const STEER: Scenario = {
  name: "a second message steered into the running turn",
  setup: () => { scriptedSdk.script(heldTurn("g1")); },
  steps: [send(ownerMsg("s1", "sierra first")), send(ownerMsg("s2", "sierra second")), release("g1")],
};

/** A message arrives while a cron turn runs and is steered into it: its row stays open until that turn's reply lands. */
export const STEER_INTO_CRON: Scenario = {
  name: "a message steered into a running cron turn",
  setup: () => { scriptedSdk.script(heldTurn("cron")); },
  steps: [
    step("cron fires", (h: IngressHarness) => { h.cron(OWNER_KEY, "CRON check the weather"); }),
    send(ownerMsg("c1", "charlie into cron")),
    release("cron"),
  ],
};

/** Two messages pile up behind a cron turn the session is running and run together as one batch after it. */
export const BATCH_BEHIND_CRON: Scenario = {
  name: "two messages batched behind a cron turn",
  config: { steering: false },
  setup: () => { scriptedSdk.script((prompt) => [{ gate: "cron" }, { text: replyTo(prompt) }, { result: "success" }]); },
  steps: [
    step("cron fires", (h: IngressHarness) => { h.cron(OWNER_KEY, "CRON check the weather"); }),
    send(ownerMsg("b1", "bravo first")),
    send(ownerMsg("b2", "bravo second")),
    release("cron"),
  ],
};

/** The owner and a group, one message each, each on its own key. */
export const TWO_KEYS: Scenario = {
  name: "an owner message and a group message",
  steps: [send(ownerMsg("k1", "kilo owner")), send(groupMsg("k2", "kilo group"))],
};

/** A message waits in a session's queue across a clean stop, another arrives while Tomo is down. */
export const ACROSS_RESTART: Scenario = {
  name: "messages around a clean restart",
  setup: () => { scriptedSdk.script(heldTurn("g1")); },
  steps: [
    send(ownerMsg("r1", "romeo running")),
    send(groupMsg("r2", "romeo group")),
    step("stop while the turn runs", async (h) => { await h.stop(); }),
    send(ownerMsg("r3", "romeo while down")),
    step("start again", async (h) => { await h.boot(); }),
  ],
};
