import { describe, expect, it } from "vitest";
import { ALLOW, composeGates, deny, gateFailureReason, type GateDecision, type NamedGate, type ToolCall, type ToolGate } from "../src/runtime/tool-gate.js";

/**
 * `composeGates` against its written rules (runtime/tool-gate.ts), which are
 * the Claude CLI's for several PreToolUse hooks: every gate judges the
 * original call, any refusal wins with the first one's reason, the last
 * rewrite is kept, a throw refuses.
 */

const CALL: ToolCall = Object.freeze({ name: "shell", input: Object.freeze({ command: "ls" }), background: false, kind: "shell", command: "ls" });

const named = (name: string, gate: ToolGate, matcher?: string): NamedGate => ({ name, gate, ...(matcher !== undefined ? { matcher } : {}) });
const allow = (name: string) => named(name, () => ALLOW);
const refuse = (name: string, reason = `${name} says no`) => named(name, () => deny(reason));
const rewrite = (name: string, input: unknown) => named(name, () => ({ allow: true, rewrite: input }));
const thrower = (name: string) => named(name, () => { throw new Error(`${name} broke: /made-up/secret/path`); });

describe("composeGates", () => {
  it("no gates, or gates that all allow: the call goes through as it is", async () => {
    expect(await composeGates([])(CALL)).toEqual({ allow: true });
    expect(await composeGates([allow("a"), allow("b")])(CALL)).toEqual({ allow: true });
    expect(await composeGates([allow("a")])(CALL)).not.toHaveProperty("rewrite");
  });

  it("asks every gate, in list order, with the very same original call", async () => {
    const seen: Array<[string, ToolCall]> = [];
    const spy = (name: string, decision: GateDecision) => named(name, (call) => { seen.push([name, call]); return decision; });
    const composed = composeGates([
      spy("a", ALLOW),
      spy("b", { allow: true, rewrite: { command: "wrapped ls" } }),
      spy("c", deny("no")),
      spy("d", { allow: true, rewrite: { command: "other" } }),
      spy("e", ALLOW),
    ]);
    await composed(CALL);
    expect(seen.map(([name]) => name)).toEqual(["a", "b", "c", "d", "e"]);
    // Not a copy, and not an earlier gate's rewrite: gates after a rewrite and after a refusal are still asked about the original.
    for (const [, call] of seen) expect(call).toBe(CALL);
  });

  it("waits for an async gate before asking the next", async () => {
    const order: string[] = [];
    const slow = named("slow", async () => { await new Promise((resolve) => setTimeout(resolve, 5)); order.push("slow"); return ALLOW; });
    const fast = named("fast", () => { order.push("fast"); return ALLOW; });
    await composeGates([slow, fast])(CALL);
    expect(order).toEqual(["slow", "fast"]);
  });

  it("any refusal wins, wherever it stands", async () => {
    for (const list of [
      [refuse("a"), allow("b"), allow("c")],
      [allow("a"), refuse("b"), allow("c")],
      [allow("a"), allow("b"), refuse("c")],
    ]) {
      const decision = await composeGates(list)(CALL);
      expect(decision.allow).toBe(false);
    }
  });

  it("a refusal wins over a rewrite before it and after it, and the rewrite is not returned", async () => {
    const before = await composeGates([rewrite("a", { command: "x" }), refuse("b")])(CALL);
    const after = await composeGates([refuse("a"), rewrite("b", { command: "x" })])(CALL);
    expect(before).toEqual({ allow: false, reason: "b says no" });
    expect(after).toEqual({ allow: false, reason: "a says no" });
  });

  it("the reason is the first refusal's, in list order", async () => {
    expect(await composeGates([allow("a"), refuse("b"), refuse("c"), refuse("d")])(CALL)).toEqual({ allow: false, reason: "b says no" });
    // In list order, not in the order the answers arrive.
    const slow = named("slow", async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return deny("slow says no"); });
    expect(await composeGates([slow, refuse("fast")])(CALL)).toEqual({ allow: false, reason: "slow says no" });
  });

  it("the last rewrite is kept, whole; an earlier one is dropped, not merged", async () => {
    const first = { command: "first", extra: 1 };
    const last = { command: "last" };
    const decision = await composeGates([rewrite("a", first), allow("b"), rewrite("c", last), allow("d")])(CALL);
    expect(decision).toEqual({ allow: true, rewrite: { command: "last" } });
    expect((decision as { rewrite: unknown }).rewrite).toBe(last);
    // The list's order decides, so the gate that must not be overridden goes last.
    expect(await composeGates([rewrite("c", last), rewrite("a", first)])(CALL)).toEqual({ allow: true, rewrite: first });
  });

  it("an allow after a rewrite does not undo it", async () => {
    expect(await composeGates([rewrite("a", { command: "x" }), allow("b")])(CALL)).toEqual({ allow: true, rewrite: { command: "x" } });
  });

  it("a gate that throws or rejects refuses, with a fixed reason that names the gate and not the error", async () => {
    const rejecting = named("rejects", async () => { throw new Error("async /made-up/secret/path"); });
    for (const gate of [thrower("breaks"), rejecting]) {
      const decision = await composeGates([allow("a"), gate, allow("z")])(CALL);
      expect(decision).toEqual({ allow: false, reason: gateFailureReason(gate.name) });
      expect((decision as { reason: string }).reason).toContain(gate.name);
      expect((decision as { reason: string }).reason).not.toContain("secret");
    }
  });

  it("a throw refuses even when another gate rewrote, and the other gates are still asked", async () => {
    const asked: string[] = [];
    const spy = named("late", () => { asked.push("late"); return ALLOW; });
    expect(await composeGates([rewrite("a", { command: "x" }), thrower("b"), spy])(CALL)).toEqual({ allow: false, reason: gateFailureReason("b") });
    expect(asked).toEqual(["late"]);
  });

  it("a throw and a refusal: the first of them in list order gives the reason", async () => {
    expect(await composeGates([thrower("a"), refuse("b")])(CALL)).toEqual({ allow: false, reason: gateFailureReason("a") });
    expect(await composeGates([refuse("a"), thrower("b")])(CALL)).toEqual({ allow: false, reason: "a says no" });
  });

  it("onGateError hears the gate's name and its error", async () => {
    const heard: Array<[string, unknown]> = [];
    const error = new Error("boom");
    const composed = composeGates([allow("a"), named("b", () => { throw error; })], { onGateError: (name, err) => heard.push([name, err]) });
    await composed(CALL);
    expect(heard).toEqual([["b", error]]);
  });

  it("a listener that throws changes nothing: the call is refused and the later gates are still asked", async () => {
    const asked: string[] = [];
    const late = named("late", () => { asked.push("late"); return deny("late says no"); });
    const composed = composeGates([thrower("a"), late], { onGateError: () => { throw new Error("the log broke"); } });
    expect(await composed(CALL)).toEqual({ allow: false, reason: gateFailureReason("a") });
    expect(asked).toEqual(["late"]);
  });

  it("a rewrite that is not an input object refuses, as the Claude adapter's does", async () => {
    for (const bad of [null, "ls", 5, true, ["ls"]]) {
      expect(await composeGates([rewrite("a", bad)])(CALL), JSON.stringify(bad)).toEqual({ allow: false, reason: gateFailureReason("a") });
    }
    // A later good rewrite does not rescue it.
    expect(await composeGates([rewrite("a", null), rewrite("b", { command: "x" })])(CALL)).toEqual({ allow: false, reason: gateFailureReason("a") });
  });

  it("an answer that is not a decision refuses", async () => {
    for (const bad of [undefined, null, true, "allow", {}, { allow: "yes" }, { allow: 1 }, { allow: false }, { allow: false, reason: 5 }]) {
      const gate = named("a", () => bad as unknown as GateDecision);
      expect(await composeGates([gate, allow("b")])(CALL), JSON.stringify(bad)).toEqual({ allow: false, reason: gateFailureReason("a") });
    }
  });

  it("a gate with a matcher is asked only about the tool of that name", async () => {
    const asked: string[] = [];
    const resume = named("resume", (call) => { asked.push(call.name); return deny("capped"); }, "SendMessage");
    const composed = composeGates([allow("a"), resume, allow("z")]);
    expect(await composed(CALL)).toEqual({ allow: true });
    expect(await composed({ ...CALL, name: "sendmessage" })).toEqual({ allow: true });
    expect(await composed({ ...CALL, name: "xSendMessage" })).toEqual({ allow: true });
    expect(asked).toEqual([]);
    expect(await composed({ name: "SendMessage", input: { to: "a1" }, background: false, kind: "other" })).toEqual({ allow: false, reason: "capped" });
    expect(asked).toEqual(["SendMessage"]);
  });

  it("a matcher that is the empty string matches no tool with a name", async () => {
    expect(await composeGates([named("a", () => deny("no"), "")])(CALL)).toEqual({ allow: true });
  });

  it("the list is read when the gates are composed: a later change to the array does not reach it", async () => {
    const list = [allow("a")];
    const composed = composeGates(list);
    list.push(refuse("late"));
    expect(await composed(CALL)).toEqual({ allow: true });
  });
});

/**
 * The CLI's merge, written out by hand from what tomo relies on (a `deny`
 * from any hook wins; the last `updatedInput` is kept; a hook entry with
 * `onFailure: "block"` that throws blocks), run over the same gates as hook
 * outputs. `composeGates` must reach the same end for every mix.
 */
describe("composeGates equals the CLI's merge of the same gates as PreToolUse hooks", () => {
  type HookOut = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } };
  type Outcome = { run: false } | { run: true; input: unknown };

  /** The model: all hooks see the original payload; then deny > last updatedInput. */
  async function cliMerge(hooks: Array<() => Promise<HookOut>>, original: unknown): Promise<Outcome> {
    let blocked = false;
    let input = original;
    for (const hook of hooks) {
      let out: HookOut;
      try { out = await hook(); } catch { blocked = true; continue; }
      if (out.hookSpecificOutput?.permissionDecision === "deny") blocked = true;
      if (out.hookSpecificOutput?.updatedInput !== undefined) input = out.hookSpecificOutput.updatedInput;
    }
    return blocked ? { run: false } : { run: true, input };
  }

  it("for every list of up to four answers drawn from allow, refuse, two rewrites and a throw", async () => {
    const { asPreToolUseHook } = await import("../src/agent/claude-tool-call.js");
    const ANSWERS: Array<() => GateDecision> = [
      () => ALLOW,
      () => deny("no"),
      () => ({ allow: true, rewrite: { command: "one" } }),
      () => ({ allow: true, rewrite: { command: "two" } }),
      () => { throw new Error("broke"); },
    ];
    const lists: number[][] = [[]];
    for (let length = 1; length <= 4; length++) {
      const grow = (prefix: number[]): void => {
        if (prefix.length === length) { lists.push(prefix); return; }
        for (let i = 0; i < ANSWERS.length; i++) grow([...prefix, i]);
      };
      grow([]);
    }
    expect(lists).toHaveLength(1 + 5 + 25 + 125 + 625);
    const payload = { tool_name: "Bash", tool_input: { command: "ls" } };
    for (const list of lists) {
      const gates = list.map((answer, at) => named(`g${at}`, ANSWERS[answer]!));
      const hooks = gates.map(({ gate }) => {
        const hook = asPreToolUseHook(gate).PreToolUse[0]!.hooks[0]!;
        return () => hook(payload) as Promise<HookOut>;
      });
      const expected = await cliMerge(hooks, payload.tool_input);
      const decision = await composeGates(gates)({ name: "Bash", input: payload.tool_input, background: false, kind: "shell", command: "ls" });
      const got: Outcome = decision.allow ? { run: true, input: decision.rewrite ?? payload.tool_input } : { run: false };
      expect(got, list.join(",")).toEqual(expected);
    }
  });
});
