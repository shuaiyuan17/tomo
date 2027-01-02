import { z } from "zod";
import { PLAN_MAX_STEPS, PLAN_STEP_MAX, PROGRESS_TEXT_MAX, STEP_RESULT_MAX } from "./types.js";

export const progressShape = {
  steps: z.array(z.object({
    id: z.string().trim().min(1).max(120), label: z.string().trim().min(1).max(PLAN_STEP_MAX),
    status: z.enum(["pending", "active", "done", "skipped"]), note: z.string().max(STEP_RESULT_MAX).optional(),
  })).max(PLAN_MAX_STEPS),
  decisions: z.array(z.object({
    what: z.string().trim().min(1).max(PROGRESS_TEXT_MAX), why: z.string().trim().min(1).max(PROGRESS_TEXT_MAX),
  })).optional(),
};

/** Tools append optional decisions. A stored snapshot always carries the accumulated list. */
export const storedProgress = z.object(progressShape).required();
