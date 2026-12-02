import { beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import ts from "typescript";

/**
 * The i18n rules the compiler enforces, checked with the compiler itself.
 * Every case is a tiny virtual file, and all of them go into ONE program
 * (tsconfig's options), built once: a program re-reads and re-checks the
 * TypeScript lib and the src files it imports, which is seconds per program
 * on a slow CI runner.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
const options: ts.CompilerOptions = { ...config.options, noEmit: true, rootDir: root };

// ---------------------------------------------------------------------------
// `Translation<typeof en>` is what makes a missing key a compile error.

const EN = `{ msgs_one: "One", msgs_other: "{{count}}", step_one: "Step one", title: "Cost" }`;

const CASES = {
  dropsOne: { zh: `{ msgs_other: "{{count}}", step_one: "第一步", title: "费用" }` },
  addsZero: { zh: `{ msgs_zero: "没有", msgs_other: "{{count}}", step_one: "第一步", title: "费用" }` },
  addsFew: { zh: `{ msgs_few: "{{count}}", msgs_other: "{{count}}", step_one: "第一步", title: "费用" }` },
  zeroBesideOrdinary: { zh: `{ msgs_other: "{{count}}", step_one: "第一步", title: "费用", title_zero: "零" }` },
  missingOrdinary: { zh: `{ msgs_other: "{{count}}", step_one: "第一步" }` },
  missingOther: { zh: `{ step_one: "第一步", title: "费用" }` },
  missingStepOne: { zh: `{ msgs_other: "{{count}}", title: "费用" }` },
  extraKey: { zh: `{ msgs_other: "{{count}}", step_one: "第一步", title: "费用", extra: "多余" }` },
  nestedMissing: { zh: `{ page: {} }`, en: `{ page: { title: "Cost" } }` },
} satisfies Record<string, { zh: string; en?: string }>;
type Case = keyof typeof CASES;

const catalogFile = (name: Case) => join(root, "tests", "__virtual__", `catalog-${name}.ts`);
const catalogSources = Object.entries(CASES).map(([name, c]) => [catalogFile(name as Case),
  `import type { Translation } from "../../src/i18n/catalog.js";\nconst en = ${"en" in c ? c.en : EN} as const;\nexport const zh = ${c.zh} satisfies Translation<typeof en>;\n`] as const);

// ---------------------------------------------------------------------------
// Every owner-facing outlet takes `OwnerText`, so a fixed English string
// cannot reach the owner without a catalog: each line of a virtual file
// calls one outlet, and exactly the plain-string calls must fail to type-check.

const outletsFile = join(root, "tests", "__virtual__", "owner-outlets.ts");
const OUTLETS = [
  "agent.notifyOwner(TEXT)",
  "agent.sendNotification(TEXT)",
  "notices.notifyOwner(TEXT)",
  "notices.sendOwnerNotice(TEXT, undefined)",
  "notices.sendNotification(TEXT)",
  "health.notifyOwner(TEXT)",
  "errors.send(TEXT, report)",
  "credentials.notifyOwner?.(TEXT)",
  "capture.open(view, TEXT)",
  "capture.notify(TEXT)",
  "commandDeps.sendToOwnerDm(owner, TEXT)",
];
const outletsSource = [
  `import type { Agent } from "../../src/agent.js";`,
  `import type { OwnerNotices } from "../../src/agent/owner-notices.js";`,
  `import type { McpHealthMonitorDeps } from "../../src/agent/mcp-health.js";`,
  `import type { OwnerErrorNotifierDeps, SuppressedErrorReport } from "../../src/agent/owner-error-notice.js";`,
  `import type { CaptureChannel, BrokerDeps, CredentialRequestView } from "../../src/credentials/broker.js";`,
  `import type { ChatCommandDeps } from "../../src/agent/commands.js";`,
  `import type { OwnerConfig } from "../../src/owner.js";`,
  `import { ownerT, raw } from "../../src/i18n/index.js";`,
  `declare const agent: Agent, notices: OwnerNotices, health: McpHealthMonitorDeps, errors: OwnerErrorNotifierDeps, report: SuppressedErrorReport;`,
  `declare const credentials: BrokerDeps, capture: CaptureChannel, view: CredentialRequestView, commandDeps: ChatCommandDeps, owner: OwnerConfig;`,
  `const t = ownerT("commands");`,
  `export async function run(): Promise<void> {`,
  ...OUTLETS.flatMap((call) => [call.replace("TEXT", `"plain English"`), call.replace("TEXT", `t("newSession")`), call.replace("TEXT", `raw("model output")`)])
    .map((line) => `  await ${line};`),
  `}`,
].join("\n");

let catalogErrors: Record<Case, string>;
let outletDiagnostics: ts.Diagnostic[];

beforeAll(() => {
  const sources = new Map<string, string>([...catalogSources, [outletsFile, outletsSource]]);
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => {
    const code = sources.get(name);
    return code !== undefined ? ts.createSourceFile(name, code, version) : getSourceFile(name, version, ...rest);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => sources.has(name) || fileExists(name);
  const program = ts.createProgram([...sources.keys()], options, host);
  catalogErrors = Object.fromEntries(Object.keys(CASES).map((name) => [name,
    ts.getPreEmitDiagnostics(program, program.getSourceFile(catalogFile(name as Case))).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n")])) as Record<Case, string>;
  outletDiagnostics = [...ts.getPreEmitDiagnostics(program, program.getSourceFile(outletsFile))];
}, 60_000);

describe("Translation<typeof en>", { timeout: 30_000 }, () => {
  it("accepts a translation without the plural forms its language lacks", () => {
    expect(catalogErrors.dropsOne).toBe("");
  });
  it("accepts a `_zero` (or `_few`) English lacks, beside an English `_other`, but not beside an ordinary key", () => {
    expect(catalogErrors.addsZero).toBe("");
    expect(catalogErrors.addsFew).toBe("");
    expect(catalogErrors.zeroBesideOrdinary).toContain("'title_zero' does not exist");
  });
  it("rejects a missing ordinary key", () => {
    expect(catalogErrors.missingOrdinary).toContain("'title' is missing");
  });
  it("rejects a missing `_other`", () => {
    expect(catalogErrors.missingOther).toContain("'msgs_other' is missing");
  });
  it("treats `step_one` with no `step_other` as ordinary: leaving it out is an error", () => {
    expect(catalogErrors.missingStepOne).toContain("'step_one' is missing");
  });
  it("rejects a key English does not have", () => {
    expect(catalogErrors.extraKey).toContain("'extra' does not exist");
  });
  it("checks nested namespaces the same way", () => {
    expect(catalogErrors.nestedMissing).toContain("'title' is missing");
  });
});

describe("owner-facing outlets", () => {
  it("reject a plain string and accept translated or explicitly raw text", () => {
    const failing = outletDiagnostics.map((d) => {
      const file = d.file!;
      const line = file.getLineAndCharacterOfPosition(d.start!).line;
      return file.text.split("\n")[line].trim();
    });
    expect(failing).toEqual(OUTLETS.map((call) => `await ${call.replace("TEXT", `"plain English"`)};`));
  });
});
