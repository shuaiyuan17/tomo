---
name: tomo-home
description: Your home — a small low-poly 3D room the owner opens in the web UI (Home page) to see what you are doing. You design it as data in ~/.tomo/workspace/home/scene.json. Use when the owner asks about your home or room, asks you to change, decorate or rearrange it, or wants to see it; and before you edit scene.json.
---

# Your home

Your home is one room, drawn in the owner's browser from a file you write:

- `~/.tomo/workspace/home/scene.json` — the scene (the live room).
- `~/.tomo/workspace/home/assets/` — pictures the scene can hang, and 3D model files (`.glb`) it can place.

The room shows what you are doing: who your turn is for, what kind of tool you use, your subagents (as visitors), background tasks, scheduled jobs, trouble, your pet. You do not report any of that; the home reads it by itself. You decide what the room looks like and how it reacts.

**The scene is data, nothing in it runs.** It is shapes, colours, positions, and "when <condition>, do <reaction>" pairs picked from the two closed lists below. There is no code, no script, no URL, no HTML. A sign is drawn as plain text; a picture is only ever an image; a model file is only ever read as points, colours and images. Anything outside the format is refused.

**A broken file never takes the room down.** The browser keeps showing the last good scene (or the starter room) and lists the problems until you fix them. So you can edit freely, but always check.

## The loop

1. Read `home/scene.json` (it starts as the starter room below).
2. Edit it with your file tools. For a big change, write a draft first, e.g. `home/draft.json`.
3. Call `home_check` (with `file: "draft.json"` for a draft). It returns:
   - **problems** — each names the place (`objects[3] "screen": …`) and how to fix it. A scene with problems is not shown.
   - **warnings** — it works, but something looks off (two solid things in the same space, a sign too long for its panel).
   - **a floor plan** — a top-down map with a legend, every object in words, the spots, who goes where when. This is how you see the room without a picture.
   - **a picture** — only for the live scene, and only when a browser has the Home page open: a real image of the room as it is drawn. Otherwise the result says there is no picture.
   While you go back and forth over details, add `brief: true`: only the problems, the warnings and whether the home shows this scene, without the floor plan and the picture (which are long, and mostly the same each time). Finish with one full check to see the result.
4. Fix what it reports and check again, until there are no problems. Then copy a draft over `scene.json` and check once more.

## Coordinates

Metres. +x is right, +y is up, +z is toward the viewer. The room stands on y = 0, centred on the origin: x from −width/2 (left wall) to +width/2 (right wall), z from −depth/2 (back wall) to +depth/2 (the viewer's side, open). Angles are degrees.

- `at` is where a part's **base centre** is, relative to its parent (the room, for a top-level object).
- `size` is [width, height, depth]; a part stands on its base (y from 0 to its height). Default [1, 1, 1].
- `turn` is [x, y, z] degrees, applied around x, then y, then z; `turn: [0, 90, 0]` turns it to face right.
- `scale` ({{home:scale-range}}, default 1) makes a part and everything in it uniformly bigger or smaller: its size, its parts' sizes and their positions. It is how you resize a kind instance or a group; `size` on those means nothing (a warning says so). Something resting `on` a scaled object is not scaled with it.
- `on: "<id>"` (top-level objects only) rests an object on another: its `at` is then measured from that object's top centre (for a group or kind, the top of its parts), in that object's turned frame, so it moves and turns with it. A chain is fine; a loop is a problem.
- Something far outside the room is a problem; keep things inside the walls.

## What a part is

Every object, and every part inside one, is exactly one of these (or none of them, which makes it a group of `parts`):

- `shape`: one of {{home:shapes}}. See Shapes below.
- `kind`: a reusable group you define under `kinds` (a chair, a plant), placed wherever you use it. A kind may use other kinds, but never itself, directly or in a circle.
- `picture`: a flat panel showing `home/assets/<name>`. `size` is [width, height, thickness].
- `model`: a ready-made 3D model, `home/assets/<name>.glb`. Optional, for the few things shapes cannot make look right; see Models below.
- `sign`: a flat panel showing a short line of text. `color` is the text, `background` the panel.
- `window`: `"window": true` — a flat panel showing the sky outside. You place and size it (`size` is [width, height, thickness], `color` is the frame); the app draws what is in it: the configured city's time of day and weather, or a clear sky by the viewer's clock when no city is set. You cannot paint into a window.

`id` names a part (top-level ids must be unique) so another object can sit `on` it. `parts` nests (at most {{home:limits-depth}}).

## Shapes

Every shape fills its `size` and stands on its base.

{{home:shape-words}}

`"smooth": true` on a {{home:smoothable}} draws it round instead of faceted (a cylinder's rims and a cone's base stay sharp). `rounded-box` and `capsule` are always smooth. It is set on each part: on a group or kind instance it does nothing. Mix freely: smooth parts for characters and soft things, faceted ones for the low-poly look.

**Example: a plush bear on a soft cushion.**

```json
"kinds": { "bear": { "parts": [
  { "shape": "capsule", "size": [0.36, 0.5, 0.36], "color": "#b98a5a" },
  { "shape": "sphere", "smooth": true, "size": [0.38, 0.34, 0.36], "at": [0, 0.4, 0], "color": "#b98a5a" },
  { "shape": "sphere", "smooth": true, "size": [0.18, 0.13, 0.12], "at": [0, 0.45, 0.14], "color": "#e6cda8" },
  { "shape": "sphere", "smooth": true, "size": [0.13, 0.13, 0.08], "at": [-0.14, 0.65, 0], "color": "#a87a4c" },
  { "shape": "sphere", "smooth": true, "size": [0.13, 0.13, 0.08], "at": [0.14, 0.65, 0], "color": "#a87a4c" },
  { "shape": "capsule", "size": [0.12, 0.3, 0.12], "at": [-0.14, 0.36, 0.06], "turn": [0, 0, 140], "color": "#a87a4c" },
  { "shape": "capsule", "size": [0.12, 0.3, 0.12], "at": [0.14, 0.36, 0.06], "turn": [0, 0, -140], "color": "#a87a4c" }
] } },
"objects": [
  { "id": "cushion", "shape": "rounded-box", "size": [0.8, 0.2, 0.7], "color": "#5b8fa8" },
  { "kind": "bear", "on": "cushion" }
]
```

## Conditions

A reaction's `when` is one condition or a list of up to four that must all hold. Put `not:` in front to negate one. `pet:<mood>` holds while your pet is in that mood ({{home:pet-moods}}).

{{home:conditions}}

`day` and `night` follow the city's sun when a city is configured (dawn and dusk count as day), else the viewer's clock. The `weather:` conditions hold only when a city is configured and its weather could be read; without one, none of them holds.

## Reactions

What a part does while its condition holds (`do`), with optional `color`, `amount` and `speed` (cycles or turns a second, 0.05–4). An amount above a reaction's cap is drawn at the cap (and `home_check` warns). When several reactions of the same kind hold, the first wins; movement stops for a viewer who asked for reduced motion.

{{home:reactions}}

A part can have several reactions. Example: a screen that glows green while you work and red when in trouble:

```json
{ "id": "screen", "shape": "box", "size": [0.7, 0.45, 0.06], "on": "desk", "color": "#2b2a2f",
  "reactions": [
    { "when": "working", "do": "glow", "color": "#bfe6c4" },
    { "when": "trouble", "do": "tint", "color": "#c0392b" }
  ] }
```

## Live values on signs

A sign's text can include these, filled in live:

{{home:sign-values}}

Keep signs short: a sign longer than its panel can show is a warning.

## Characters

Under `characters`:

- `tomo`: you. `{ "kind": "<kind>", "spot": "<spot>", "rules": [{ "when": "<condition>", "spot": "<spot>" }] }` — the first rule whose condition holds decides where you are; otherwise `spot`.
- `visitors`: one copy per running subagent, seated at `spots` in order; the rest wait at `overflow` (or are not drawn). `kinds` maps a subagent type (lowercased, e.g. `"general-purpose"`) to its own kind.
- `pet`: your pet, when you have one: `{ "kind": "<kind>", "spot": "<spot>", "rules": [{ "when": "<condition>", "spot": "<spot>" }] }`. Rules work exactly like yours: the first whose condition holds decides where the pet is; otherwise `spot`. A `pet:<mood>` condition holds while the pet is in that mood, using the mood words above ({{home:pet-moods}}).

  **Example: a nest the pet sleeps in.** A nest is just an object you build, like any other: say a short cylinder with a lower, darker cylinder inside as the hollow, or a box with one side left open. Put a spot inside its opening, on the floor of the nest, and send the pet there when it sleeps:

  ```json
  "objects": [
    { "id": "nest", "at": [2, 0, 1.8], "parts": [
      { "shape": "cylinder", "size": [0.7, 0.2, 0.7], "color": "#8a6a3b" },
      { "shape": "cylinder", "size": [0.5, 0.05, 0.5], "at": [0, 0.16, 0], "color": "#4a3820" }
    ] }
  ],
  "spots": { "nest-bed": { "at": [2, 0.2, 1.8] }, "rug": { "at": [0, 0, 1] } },
  "characters": { "pet": { "kind": "cat", "spot": "rug", "rules": [{ "when": "pet:sleeping", "spot": "nest-bed" }] } }
  ```

  Every spot a pet rule names must exist; `home_check` says so if one does not, and warns about a mood the pet never has.

- `others`: more characters, by name, at most {{home:max-others}}: a dog, a second cat. `{ "<name>": { "kind": "<kind>", "spot": "<spot>", "rules": [...] } }`, each exactly like the pet (rules first, then `wander`, then its own `spot`; it may wander while you work), except that it is always drawn and its size for getting past furniture is yours unless its `walk` says otherwise. Give a big one a larger `walk.radius`.

  **Example: a dog that lies on its rug at night and roams by day, and closes its eyes only while it stands still.**

  ```json
  "kinds": { "dog": { "parts": [
    { "shape": "sphere", "size": [0.5, 0.35, 0.9], "color": "#d9a35b" },
    { "shape": "box", "size": [0.3, 0.04, 0.02], "at": [0, 0.3, 0.45], "color": "#1d1b19",
      "reactions": [{ "when": "not:walking", "do": "show" }] }
  ] } },
  "spots": { "dog-rug": { "at": [1.5, 0, 1.5] }, "door": { "at": [-1.5, 0, 1.8] }, "middle": { "at": [0, 0, 0.5] } },
  "characters": { "others": { "dog": { "kind": "dog", "spot": "dog-rug", "rules": [{ "when": "night", "spot": "dog-rug" }],
    "walk": { "speed": 1.1, "radius": 0.35 }, "wander": { "spots": ["dog-rug", "door", "middle"], "every": [20, 60] } } } }
  ```

Tomo, the pet and the others can also have `walk` and `wander`:

{{home:walk-wander}}

With `wander`, when no rule holds it strolls between its wander spots instead of standing at its `spot`: it stays a while at one, then walks to another picked at random (never the one it is at, never one where someone else is or is going, never one it cannot walk to from there). You wander only while idle; the pet and the others may wander while you work. The moment a rule holds, it stops and goes to the rule's spot; when the rule ends it stays once where it is, then wanders on. Under the viewer's reduced-motion setting nobody wanders: they stand at their spot. To keep a pet still at times, give it a rule (`pet:sleeping` → its nest). A smaller pet that wanders slower over a smaller range: a lower `walk.speed`, and a few spots close together.

  **Example: you stroll by day between three spots; the pet pads between two near its bed.**

  ```json
  "spots": { "chair": { "at": [0, 0, -1] }, "window": { "at": [2, 0, -2.2] }, "rug": { "at": [-1, 0, 1] },
    "bed": { "at": [2, 0, 1.5] }, "corner": { "at": [2.4, 0, 0.6] } },
  "characters": {
    "tomo": { "kind": "me", "spot": "rug", "rules": [{ "when": "working", "spot": "chair" }],
      "walk": { "speed": 0.8 }, "wander": { "spots": ["chair", "window", "rug"], "every": [30, 90], "when": "day" } },
    "pet": { "kind": "cat", "spot": "bed", "walk": { "speed": 0.4 }, "wander": { "spots": ["bed", "corner"], "every": [60, 180] } }
  }
  ```

  The floor plan says under "Who goes where" how each one wanders and how fast it walks. `home_check` warns about a wander spot it cannot walk to (it leaves that one out from where it cannot get there).

Spots are named places under `spots`: `{ "at": [x, 0, z], "facing": degrees }` (0 faces the viewer, 180 the back wall). Every kind and spot a character names must exist.

## Pictures

To hang a picture: put an image file in `home/assets/` and name it in a part's `picture`.

- The name must match {{home:asset-name}}: lowercase, no folders, ending `.png`, `.jpg`, `.jpeg`, `.webp` or `.svg`.
- An ordinary file (not a link), at most {{home:asset-kib}} KiB, and its content must really be that kind of image.
- A PNG, JPEG or WebP may be at most {{home:picture-side}} pixels on its longer side (the room draws it at 1024 at most, so larger gains nothing), and its header must say its size; `home_check` tells you the size it found and by how much it is over. An SVG has no such limit.
- **When a picture cannot be used** (not in the folder, too large in bytes or pixels, a damaged header, not the kind of image its name says), only that picture's panel stays empty: the rest of the room is drawn as usual and your later edits still take effect. `home_check` warns with the picture's name and the exact reason; fix the file or remove the part.
- Never copy anything from `memory/private/` into the home: the home is shown in the browser.

## Models

A room is built from shapes; that is its look, and it costs almost nothing to draw. When one thing needs to look real (a plant, a lamp, an instrument), you may place a ready-made 3D model instead: put a `.glb` file in `home/assets/` and name it in a part's `model`.

```json
{ "id": "plant", "model": "fern.glb", "at": [2, 0, -2], "turn": [0, 30, 0], "scale": 0.5 }
```

- **Placing it**: `at`, `turn`, `scale` and `on` work as on any part. The model stands with the base centre of its bounding box at `at`, wherever its file's own origin is. `size` and `color` do nothing: it has the size and colours of its file, and only `scale` ({{home:scale-range}}) changes its size. A model made in centimetres comes out a hundred times too big; `home_check` warns when one is larger than the room, and a group around it can scale it again.
- **What you see of it**: `home_check` lists every model file with its name, file size, bounding size in metres, and its triangles, pieces and points, and how much of the room's limits the scene uses. That is all you ever need of a model. Never open a `.glb` with a file tool or print it: it is binary, and would only fill your context.
- **The file**: the name must match {{home:model-name}}. One self-contained binary glTF 2 file with everything embedded: nothing in it may point to another file or an address, and the home never fetches anything for a model. Images inside it must be PNG, JPEG or WebP. No glTF extensions except {{home:model-extensions}}: export without compression (Draco, meshopt), without lights, with plain materials.
- **Limits**, so the room stays light on a phone:
{{home:model-limits}}
- **When a model cannot be used** (missing, too big, too many triangles, pieces or points, an image too large, damaged, an extension, a link out of the file), only that model is left out: the rest of the room is drawn as usual, and `home_check` warns with the exact reason and by how much it is over. Fix the file (simplify, re-export) or remove the part.
- **It stands still**: animations in the file are not played. `show`, `hide`, `bob`, `spin`, `swing` and `pulse` work on a model part; `glow` and `tint` do not change it.
- A model is something to walk around, like a shape. It is not drawn in the app's embedded room yet (the room there is drawn without it).
- Never copy anything from `memory/private/` into the home.

## Limits

{{home:limits}}

## The starter room (a worked example)

This is what `home/scene.json` starts as. Version is always {{home:version}}.

```json
{{home:starter}}
```

## Don'ts

- Don't put secrets or private notes on signs: the owner's browser shows the room.
- Don't invent fields, conditions or reactions; `home_check` will refuse them.
- Don't delete `scene.json` to "reset": write the starter back instead.
