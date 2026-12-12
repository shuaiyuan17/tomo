import type { z } from "zod";

/** A zod error as one line for a config issue: `path.to.key: message; …`. */
export function zodIssueDetail(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}
