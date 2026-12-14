import { defineTool } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { z } from "zod";
import { PetStore, PetUnreadableError, type PetState } from "./pet-store.js";

const REGULAR_FEED_HUNGER_RESTORE = 30;
const TREAT_HUNGER_RESTORE = 15;

type PetLoad =
  | { ok: true; state: PetState | null }
  | { ok: false; reply: { content: Array<{ type: "text"; text: string }>; isError: true } };

/** `store.load()`, with a pet.json that cannot be read turned into the tool's reply: it is not "no pet". */
function loadPet(store: PetStore): PetLoad {
  try {
    return { ok: true, state: store.load() };
  } catch (err) {
    if (!(err instanceof PetUnreadableError)) throw err;
    return { ok: false, reply: { content: [{ type: "text", text: `${err.message}; nothing was changed.` }], isError: true } };
  }
}

/**
 * MCP tools for the virtual pet companion system.
 *
 * State is persisted in ~/.tomo/data/pet.json. pet_status, pet_feed, pet_play
 * and pet_sleep load fresh state from disk, apply a tick (time-based decay),
 * run their action, then save — the file is always the single source of
 * truth. pet_hatch does not tick: it writes a new pet.
 *
 * Decay also runs on PetScheduler's timer (started in startForeground), so it
 * does not wait for a tool call.
 */
export function buildPetTools(petPath?: string): RuntimeTool[] {
  return [
    defineTool(
      "pet_status",
      [
        "Check on your virtual companion's current state.",
        "",
        "Returns name, stage, mood, all stats, and the last few diary entries.",
        "Also applies any time-based stat decay since the last interaction.",
        "",
        "Call at the start of any pet-related conversation to get fresh state.",
        "The mood field reflects how the pet is feeling — let it color your personality.",
      ].join("\n"),
      {},
      async () => {
        const store = new PetStore(petPath);
        const loaded = loadPet(store);
        if (!loaded.ok) return loaded.reply;
        let state = loaded.state;

        if (!state) {
          return {
            content: [{
              type: "text" as const,
              text: "No pet found. Use pet_hatch to bring one into the world.",
            }],
          };
        }

        state = store.tick(state);
        store.save(state);

        const ageMs = Date.now() - new Date(state.born_at).getTime();
        const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));
        const mood = store.computeMood(state);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              name: state.name,
              species: state.species,
              stage: state.stage,
              age_days: ageDays,
              mood,
              stats: {
                hunger:    Math.round(state.hunger),
                happiness: Math.round(state.happiness),
                energy:    Math.round(state.energy),
                health:    Math.round(state.health),
                affection: state.affection,
                effective_affection: store.effectiveAffection(state),
                care_mistakes: state.care_mistakes,
              },
              recovering: state.recovering,
              sleeping: state.sleeping,
              sleep_until: state.sleep_until,
              recent_diary: state.diary.slice(0, 3),
            }, null, 2),
          }],
        };
      },
      {
        searchHint: "pet companion status check mood stats hunger happiness energy health diary",
      },
    ),

    defineTool(
      "pet_hatch",
      [
        "Bring a new pet companion into the world.",
        "",
        "Give it a name and optionally a species. Replaces any existing pet.",
      ].join("\n"),
      {
        name: z.string().min(1).max(30).describe("The pet's name."),
        species: z.string().max(50).optional().describe(
          "Optional species (e.g. 'cloud companion', 'pixel spirit', 'tiny dragon'). Defaults to 'mystery creature'.",
        ),
      },
      async ({ name, species }) => {
        const store = new PetStore(petPath);
        // A pet.json that cannot be read still holds a pet: never hatch over it.
        const loaded = loadPet(store);
        if (!loaded.ok) return loaded.reply;
        const state = store.create(name, species ?? "mystery creature");
        return {
          content: [{
            type: "text" as const,
            text: `${name} the ${state.species} appeared as an egg. Keep an eye on them while they incubate.`,
          }],
        };
      },
      {
        searchHint: "pet hatch create new companion name species",
      },
    ),

    defineTool(
      "pet_feed",
      [
        "Feed your companion.",
        "",
        "Restores hunger and gives a small happiness boost.",
        "Pass treat=true for a bigger happiness boost (costs some energy).",
        "Only gives affection when hunger is below 50. Overfeeding above 90 has no extra effect.",
      ].join("\n"),
      {
        treat: z.boolean().optional().describe(
          "Give a special treat instead of regular food. Bigger happiness boost but costs energy.",
        ),
      },
      async ({ treat }) => {
        const store = new PetStore(petPath);
        const loaded = loadPet(store);
        if (!loaded.ok) return loaded.reply;
        let state = loaded.state;

        if (!state) {
          return {
            content: [{ type: "text" as const, text: "No pet to feed. Use pet_hatch first." }],
            isError: true,
          };
        }

        state = store.tick(state);

        if (state.stage === "egg") {
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is still an egg. They do not need food yet.`,
            }],
          };
        }

        if (state.sleeping) {
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is sleeping. Better not wake them just to eat.`,
            }],
          };
        }

        if (state.hunger >= 90) {
          const entry = `${state.name} was already full and ignored the food.`;
          state = store.addDiary(state, entry);
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                event: "too full",
                hunger:    Math.round(state.hunger),
                happiness: Math.round(state.happiness),
                affection: state.affection,
                mood:      store.computeMood(state),
                diary:     entry,
              }, null, 2),
            }],
          };
        }

        const wasHungry = state.hunger < 30;
        const earnsAffection = !state.recovering && state.hunger < 50;
        state.hunger    = Math.min(
          100,
          state.hunger + (treat ? TREAT_HUNGER_RESTORE : REGULAR_FEED_HUNGER_RESTORE),
        );
        state.happiness = Math.min(100, state.happiness + (treat ? 15 : 5));
        if (treat) state.energy = Math.max(0, state.energy - 5);
        if (earnsAffection) state.affection += 1;

        const entry = treat
          ? `${state.name} gobbled up a treat with delight!`
          : wasHungry
          ? `${state.name} was so hungry — devoured the food gratefully.`
          : `${state.name} ate contentedly.`;
        state = store.addDiary(state, entry);
        state = store.checkEvolution(state);
        store.save(state);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              event: treat ? "fed (treat)" : "fed",
              hunger:    Math.round(state.hunger),
              happiness: Math.round(state.happiness),
              affection: state.affection,
              recovering: state.recovering,
              mood:      store.computeMood(state),
              diary:     entry,
            }, null, 2),
          }],
        };
      },
      {
        searchHint: "pet feed food eat hunger treat",
      },
    ),

    defineTool(
      "pet_play",
      [
        "Play with your companion.",
        "",
        "Boosts happiness and deepens your bond (affection += 2).",
        "Costs energy and some hunger. Best when energy > 40.",
        "Each play session builds toward the next evolution stage.",
        "",
        "Optionally describe what you're doing together.",
      ].join("\n"),
      {
        activity: z.string().max(60).optional().describe(
          "What you're doing together (e.g. 'fetch', 'stargazing', 'telling stories').",
        ),
      },
      async ({ activity }) => {
        const store = new PetStore(petPath);
        const loaded = loadPet(store);
        if (!loaded.ok) return loaded.reply;
        let state = loaded.state;

        if (!state) {
          return {
            content: [{ type: "text" as const, text: "No pet to play with. Use pet_hatch first." }],
            isError: true,
          };
        }

        state = store.tick(state);

        if (state.stage === "egg") {
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is still an egg. Play can start after they hatch.`,
            }],
          };
        }

        if (state.recovering) {
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is recovering and cannot play yet. Feed them when hungry and let them rest.`,
            }],
          };
        }

        if (state.sleeping) {
          store.save(state);
          return {
            content: [{ type: "text" as const, text: `${state.name} is sleeping. Let them rest.` }],
          };
        }

        if (state.energy < 15) {
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is too tired to play right now. Try letting them sleep first.`,
            }],
          };
        }

        const act = activity ?? "played together";
        const prevStage = state.stage;
        state.happiness = Math.min(100, state.happiness + 20);
        state.energy    = Math.max(0, state.energy    - 15);
        state.hunger    = Math.max(0, state.hunger    - 8);
        state.affection += 2;

        const entry = `${state.name} ${act} — pure joy.`;
        state = store.addDiary(state, entry);
        state = store.checkEvolution(state);
        store.save(state);

        const evolved = state.stage !== prevStage;
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              event: act,
              happiness: Math.round(state.happiness),
              energy:    Math.round(state.energy),
              affection: state.affection,
              mood:      store.computeMood(state),
              ...(evolved ? { evolution: `Evolved to ${state.stage}!` } : {}),
              diary: entry,
            }, null, 2),
          }],
        };
      },
      {
        searchHint: "pet play activity fun happiness bond affection",
      },
    ),

    defineTool(
      "pet_sleep",
      [
        "Put your companion to sleep or wake them up.",
        "",
        "Sleep restores energy over time (15 pts/hr). You can set how long they sleep;",
        "they wake automatically after. Waking early preserves whatever energy was gained.",
      ].join("\n"),
      {
        action: z.enum(["sleep", "wake"]).describe("'sleep' to put them down, 'wake' to wake early."),
        hours: z.number().min(0.5).max(12).optional().describe(
          "How many hours to sleep. Defaults to 4.",
        ),
      },
      async ({ action, hours }) => {
        const store = new PetStore(petPath);
        const loaded = loadPet(store);
        if (!loaded.ok) return loaded.reply;
        let state = loaded.state;

        if (!state) {
          return {
            content: [{ type: "text" as const, text: "No pet. Use pet_hatch first." }],
            isError: true,
          };
        }

        state = store.tick(state);

        if (state.stage === "egg") {
          store.save(state);
          return {
            content: [{ type: "text" as const, text: `${state.name} is still incubating.` }],
          };
        }

        if (action === "sleep") {
          if (state.sleeping) {
            store.save(state);
            return {
              content: [{ type: "text" as const, text: `${state.name} is already sleeping.` }],
            };
          }
          const sleepHours = hours ?? 4;
          state.sleeping = true;
          state.sleep_until = new Date(Date.now() + sleepHours * 60 * 60 * 1000).toISOString();
          state = store.addDiary(state, `${state.name} curled up for a ${sleepHours}h nap.`);
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: `${state.name} is sleeping until ${new Date(state.sleep_until!).toLocaleTimeString()}.`,
            }],
          };
        } else {
          if (!state.sleeping) {
            store.save(state);
            return {
              content: [{ type: "text" as const, text: `${state.name} is already awake.` }],
            };
          }
          state.sleeping = false;
          state.sleep_until = null;
          state = store.addDiary(state, `${state.name} woke up early — a bit groggy.`);
          store.save(state);
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                event:  "woke up",
                energy: Math.round(state.energy),
                mood:   store.computeMood(state),
              }, null, 2),
            }],
          };
        }
      },
      {
        searchHint: "pet sleep wake rest energy nap",
      },
    ),

  ];
}
