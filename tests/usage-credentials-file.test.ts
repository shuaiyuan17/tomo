import { afterEach, describe, expect, it, vi } from "vitest";

// Off macOS the credentials are a file. Only a file that is not there is
// "logged out"; one that cannot be read must not say so.
const readError = vi.hoisted(() => ({ code: "ENOENT" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: async () => { throw Object.assign(new Error(`${readError.code}: credentials`), { code: readError.code }); } };
});

const { readClaudeCredentials, UsageCredentialError } = await import("../src/agent/usage-credentials.js");

const platform = process.platform;
afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });

describe("the credentials file", () => {
  it("missing: logged out; unreadable: an error that is not", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    readError.code = "ENOENT";
    await expect(readClaudeCredentials()).rejects.toMatchObject({ kind: "file_missing" });
    readError.code = "EACCES";
    const err = await readClaudeCredentials().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(UsageCredentialError);
    expect((err as { code?: string }).code).toBe("EACCES");
  });
});
