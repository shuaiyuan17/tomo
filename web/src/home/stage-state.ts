import type { HomeStatus } from "../../../src/home/status.js";
import { homeConditions, signValues } from "./evaluate.js";
import { skyOf } from "./sky.js";
import type { StageState } from "./three/stage.js";

/** What the stage shows for a status on the local clock: the same for the Home page and the embedded page (embed/). */
export function stageState(status: HomeStatus, now: number): StageState {
  return { conditions: homeConditions(status, now), values: signValues(status, now), subagents: status.subagents, fill: status.fill, hasPet: !!status.pet, sky: skyOf(status, now) };
}

/**
 * Equal for two states that look the same, so a tick that changed nothing
 * is not handed to the stage. The sun and moon move slowly: their place is
 * rounded so a tick does not redraw the window for nothing.
 */
export function stageSignature(state: StageState): string {
  return JSON.stringify([[...state.conditions].sort(), state.values, state.subagents, state.fill === undefined ? null : Math.round(state.fill * 100), state.hasPet,
    { ...state.sky, progress: Math.round(state.sky.progress * 200) }]);
}
