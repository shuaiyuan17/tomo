import { describe, expect, it } from "vitest";
import { checkHomeScene } from "../src/home/check.js";
import type { HomeScene } from "../src/home/scene.js";

/** A small fixed room, so these tests do not move when the starter changes. */
function room(): HomeScene {
  return {
    version: 1,
    room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6" },
    kinds: { me: { parts: [{ shape: "sphere", size: [0.6, 0.6, 0.6] }] }, guest: { parts: [{ shape: "sphere", size: [0.5, 0.5, 0.5] }] } },
    objects: [
      { id: "desk", shape: "box", size: [1.5, 0.8, 0.8], at: [-1.5, 0, -2], color: "#8a6244" },
      { id: "screen", shape: "box", size: [0.7, 0.4, 0.05], on: "desk", reactions: [{ when: "working", do: "glow" }] },
    ],
    spots: { chair: { at: [-1.5, 0, -1] }, seat: { at: [1.5, 0, 0] } },
    characters: { tomo: { kind: "me", spot: "chair" }, visitors: { kind: "guest", spots: ["seat"] } },
  };
}
/** Broken on purpose, so plain JSON rather than a typed scene. */
type Draft = any;

const SCHEMA_CASES: Record<string, (s: Draft) => void> = {
  "missing field": (s) => { delete s.room.floor; },
  "tuple of the wrong type": (s) => { s.objects[0].at = "here"; },
  "number of the wrong type": (s) => { s.objects[0].scale = "big"; },
  "unknown keys": (s) => { s.objects[0].colr = "#ffffff"; s.objects[0].zzzzzz = 1; },
  "reaction off the list": (s) => { s.objects[1].reactions[0].do = "glwo"; },
  "shape off the list": (s) => { s.objects[0].shape = "boxx"; },
  "version": (s) => { s.version = 2; },
  "window": (s) => { s.objects[0].window = false; },
  "enum value elsewhere": (s) => { s.objects[1].reactions[0].do = "glow"; s.objects[1].reactions[0].ease = "fast"; },
  "picture with a folder": (s) => { s.objects.push({ id: "poster", picture: "art/poster.png" }); },
  "picture of a bad name": (s) => { s.objects.push({ id: "poster", picture: "Poster.PNG" }); },
  "colour format": (s) => { s.objects[0].color = "red"; },
  "condition format": (s) => { s.objects[1].reactions[0].when = ["working", "busy"]; },
  "slug format": (s) => { s.objects[0].id = "Desk Lamp"; s.objects[1].on = "Desk Lamp"; },
  "key name": (s) => { s.kinds["Bad Kind"] = { parts: [{ shape: "box", size: [1, 1, 1] }] }; },
  "number too large": (s) => { s.objects[0].scale = 50; },
  "number too small": (s) => { s.objects[0].scale = 0.01; },
  "size of four": (s) => { s.objects[0].size = [1, 1, 1, 1]; },
  "at of two": (s) => { s.objects[0].at = [1, 1]; },
  "too many reactions": (s) => { s.objects[1].reactions = Array.from({ length: 20 }, () => ({ when: "working", do: "glow" })); },
  "every of three": (s) => { s.characters.tomo.wander = { spots: ["chair", "seat"], every: [1, 2, 3] }; },
  "wander with one spot": (s) => { s.characters.tomo.wander = { spots: ["chair"] }; },
  "wander with many spots": (s) => { s.characters.tomo.wander = { spots: Array.from({ length: 9 }, () => "chair") }; },
  "too many visitor spots": (s) => { s.characters.visitors.spots = Array.from({ length: 13 }, () => "seat"); },
  "no visitor spots": (s) => { s.characters.visitors.spots = []; },
  "sign too long": (s) => { s.objects.push({ id: "board", sign: "x".repeat(200) }); },
  "sign empty": (s) => { s.objects.push({ id: "board", sign: "" }); },
  "name too long": (s) => { s.name = "n".repeat(61); },
  "name empty": (s) => { s.name = ""; },
  "when of the wrong shape": (s) => { s.objects[1].reactions[0].when = 3; },
  "union elsewhere": (s) => { s.kinds.me = 7; },
  "every backwards": (s) => { s.characters.tomo.wander = { spots: ["chair", "seat"], every: [90, 30] }; },
  "too many objects": (s) => { s.objects = Array.from({ length: 400 }, (_, i) => ({ id: `o${i}`, shape: "box", size: [0.1, 0.1, 0.1] })); },
};

const WHOLE_CASES: Record<string, (s: Draft) => void> = {
  "duplicate ids": (s) => { s.objects.push({ id: "desk", shape: "box", size: [1, 1, 1] }); },
  "two things at once, and nothing": (s) => { s.objects.push({ id: "both", shape: "box", sign: "hi", size: [1, 1, 1] }, { id: "nothing" }); },
  "undefined kinds": (s) => { s.objects.push({ id: "k", kind: "mee" }); delete s.kinds; s.characters = {}; s.objects.push({ id: "k2", kind: "x" }); },
  "on misuse": (s) => {
    s.objects.push({ id: "self", shape: "box", size: [1, 1, 1], on: "self" }, { id: "lost", shape: "box", size: [1, 1, 1], on: "dsek" },
      { id: "group", parts: [{ shape: "box", size: [1, 1, 1], on: "desk" }] });
  },
  "pictures": (s) => { s.objects.push({ id: "p1", picture: "poster.png" }, { id: "p2", picture: "gone.png" }, { id: "p3", picture: "bad.png" }); },
  "size, smooth and background where they mean nothing": (s) => {
    s.objects.push({ id: "g", size: [1, 1, 1], parts: [{ shape: "box", size: [1, 1, 1] }] }, { id: "ki", kind: "guest", size: [1, 1, 1] },
      { id: "sm", shape: "box", size: [1, 1, 1], smooth: true }, { id: "sm2", smooth: true, parts: [{ shape: "box", size: [1, 1, 1] }] },
      { id: "bg", shape: "box", size: [1, 1, 1], background: "#ffffff" });
  },
  "reactions": (s) => {
    s.objects[1].reactions = [{ when: "working", do: "spin", amount: 45 }, { when: "working", do: "tint" }, { when: ["pet:flying", "not:pet:sleeping"], do: "glow" },
      { when: "walking", do: "glow" }, { when: ["not:walking"], do: "glow" }];
    s.kinds.lamp = { parts: [{ shape: "box", size: [1, 1, 1], reactions: [{ when: "walking", do: "glow" }] }] };
    s.objects.push({ id: "lamp", kind: "lamp" });
    s.kinds.me.parts[0].reactions = [{ when: "walking", do: "glow" }];
  },
  "a sign on a visitor": (s) => { s.kinds.guest.parts.push({ sign: "{task}" }); s.objects.push({ id: "board", sign: "{task}" }); },
  "on cycles": (s) => {
    s.objects.push({ id: "a", shape: "box", size: [1, 1, 1], on: "b" }, { id: "b", shape: "box", size: [1, 1, 1], on: "c" }, { id: "c", shape: "box", size: [1, 1, 1], on: "a" });
  },
  "unused kind": (s) => { s.kinds.spare = { parts: [{ shape: "box", size: [1, 1, 1] }] }; },
  "nested ids in places": (s) => { s.kinds.me.parts[0].parts = [{ id: "eye", shape: "sphere", size: [0.1, 0.1, 0.1], smooth: true, background: "#000000" }]; },
};

function outcome(change: (s: Draft) => void, options = {}) {
  const s: Draft = structuredClone(room());
  change(s);
  const { ok, problems, warnings } = checkHomeScene(s, options);
  return { ok, problems, warnings };
}

describe("home check: every problem in words, as before", () => {
  for (const [name, change] of Object.entries(SCHEMA_CASES)) {
    it(`schema: ${name}`, () => { expect(outcome(change)).toMatchSnapshot(); });
  }
  for (const [name, change] of Object.entries(WHOLE_CASES)) {
    it(`whole scene: ${name}`, () => {
      expect(outcome(change, { assets: new Set(["poster.png", "bad.png"]), refusedAssets: new Map([["bad.png", "it is not an image"]]) })).toMatchSnapshot();
    });
  }
});
