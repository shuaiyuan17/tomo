import { afterEach, expect, it } from "vitest";
import { sandboxRunsHere } from "./helpers/sandbox-exec.js";

// The macOS CI job sets TOMO_SANDBOX_TESTS=required so a runner without the
// kernel sandbox fails the sandbox files rather than skipping their executed cases.

const before = process.env.TOMO_SANDBOX_TESTS;
afterEach(() => {
  if (before === undefined) delete process.env.TOMO_SANDBOX_TESTS; else process.env.TOMO_SANDBOX_TESTS = before;
});

it("a missing sandbox only skips when the sandbox is not required", () => {
  delete process.env.TOMO_SANDBOX_TESTS;
  expect(sandboxRunsHere("/nonexistent/sandbox-exec", "/nonexistent/zsh")).toBe(false);
});

it("a missing sandbox fails when the sandbox is required", () => {
  process.env.TOMO_SANDBOX_TESTS = "required";
  expect(() => sandboxRunsHere("/nonexistent/sandbox-exec", "/nonexistent/zsh")).toThrow(/would be skipped/);
});
