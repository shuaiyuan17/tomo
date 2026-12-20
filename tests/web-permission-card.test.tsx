import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebBootstrap, WebPermissionRequest } from "../src/web/protocol.js";
import { PermissionCard, PermissionGranted, permissionError } from "../web/src/permission-card.js";

const request: WebPermissionRequest = {
  id: "7a1c2a9e-0000-4000-8000-000000000001", code: "K7Q", group: "Weekend project", path: "/srv/checkouts/app",
  access: "write", reason: "run the test suite", command: "cd /srv/checkouts/app && npm test", expiresAt: Date.now() + 120_000,
};

describe("the permission card", () => {
  const bootstrap = { epoch: "e0e0e0e0-0000-4000-8000-000000000000", csrfToken: "csrf" } as unknown as WebBootstrap;

  it("shows the group, the access, the path and the unverified reason, with exactly three answers", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, bootstrap, refresh: async () => bootstrap }));
    for (const text of ["Weekend project", "Write", "/srv/checkouts/app", "run the test suite", "not verified"]) expect(html).toContain(text);
    // A button's label is its text between tags (icons render as empty <svg> elements).
    const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].split(/<[^>]*>/).filter(Boolean).join(""));
    expect(buttons).toEqual(["Triggering call", "Allow once", "Always allow", "Deny"]);
  });

  it("says what Allow once covers, and an Always allow leaves its grant ID on screen", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, bootstrap, refresh: async () => bootstrap }));
    expect(html).toContain("Allow once covers file reads and writes; shell access needs Always allow.");
    const done = renderToStaticMarkup(createElement(PermissionGranted, { granted: { grantId: "G-ABCDEF", group: "Weekend project", path: "/srv/checkouts/app" }, onClose: () => {} }));
    expect(done).toContain("Always allowed · ID");
    expect(done).toMatch(/data-testid="permission-grant-id">G-ABCDEF</);
    expect(done).toContain('aria-label="Copy grant ID"');
  });

  it("keeps the triggering call folded away until opened", () => {
    const html = renderToStaticMarkup(createElement(PermissionCard, { request, bootstrap, refresh: async () => bootstrap }));
    expect(html).toContain("Triggering call");
    expect(html).not.toContain("npm test");
    const plain = renderToStaticMarkup(createElement(PermissionCard, { request: { ...request, command: undefined }, bootstrap, refresh: async () => bootstrap }));
    expect(plain).not.toContain("Triggering call");
  });

  it("a held tool call shows the tool and what it would do, its detail folded, and no Always allow", () => {
    const action = { ...request, path: "", reason: "", command: "the whole brief", action: { tool: "task_spawn", summary: "start a background task: “Fix the build”" } };
    const html = renderToStaticMarkup(createElement(PermissionCard, { request: action, bootstrap, refresh: async () => bootstrap }));
    for (const text of ["Weekend project", "task_spawn", "start a background task: “Fix the build”", "Allow once runs this one call"]) expect(html).toContain(text);
    expect(html).not.toContain("the whole brief");
    expect(html).not.toContain('data-testid="permission-path"');
    const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1].split(/<[^>]*>/).filter(Boolean).join(""));
    expect(buttons).toEqual(["In full", "Allow once", "Deny"]);
  });

  it("words the fixed refusal codes (the answer's own route: web-api.test.ts)", () => {
    expect(permissionError("permission_closed")).toContain("expired");
    expect(permissionError("permission_config_unwritable")).toContain("config.json");
    expect(permissionError("whatever")).toBe("Could not send. Try again.");
  });
});
