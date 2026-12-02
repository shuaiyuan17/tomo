import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resources as daemonResources } from "../src/i18n/resources.js";
import { resources as webResources } from "../web/src/i18n/resources.js";
import { catalogProblems, readSources, type CatalogSet } from "./helpers/i18n-catalogs.js";
import { findEscapeHatches, type Source } from "./helpers/i18n-ast.js";
import { LOCALES } from "../src/i18n/locales.js";

/**
 * The i18n checks that read the source tree: the shipped catalogs against the
 * keys src/ and web/src/ use, and the OwnerText escape hatches in src/. src/
 * is read and parsed once for both.
 */
const SRC = readSources(["src"]);

/** Every shipped catalog set. tsc already rejects a missing or extra key; this adds placeholders and unused keys. */
const SETS: CatalogSet[] = [
  { name: "daemon", resources: daemonResources, sources: SRC },
  { name: "web", resources: webResources, sources: readSources(["web/src"]), defaultNS: "common" },
];

// Parsing every source file for translator calls takes a few hundred ms here, more on a slow CI runner.
describe("the shipped catalogs", { timeout: 30_000 }, () => {
  for (const set of SETS) {
    it(`${set.name}: every locale is present`, () => {
      expect(Object.keys(set.resources).sort()).toEqual([...LOCALES].sort());
    });
    it(`${set.name}: same keys and placeholders in every locale, and every key used`, () => {
      expect(catalogProblems(set)).toEqual([]);
    });
  }
});

describe("the catalog check itself", () => {
  const en = { greet: "Hi {{name}}", msgs_one: "One message from {{name}}", msgs_other: "{{count}} messages from {{name}}", step_one: "Step one", page: { title: "Cost" } };
  const zhOk = { greet: "你好，{{name}}", msgs_other: "{{name}} 发来 {{count}} 条消息", step_one: "第一步", page: { title: "费用" } };
  const source = `const t = ownerT("ns"); t("greet"); t("msgs", { count }); t("step_one"); t("page.title");`;
  const files = (text: string, ext = "ts") => [{ path: `/fixture/a.${ext}`, file: `a.${ext}`, text }];
  const check = (zh: object, english: object = en, src = source) =>
    catalogProblems({ name: "fixture", resources: { en: { ns: english }, "zh-Hans": { ns: zh } }, sources: files(src) });

  it("passes a complete translation that drops `_one`", () => {
    expect(check(zhOk)).toEqual([]);
  });
  it("catches a missing key, an extra key and an empty text", () => {
    expect(check({ ...zhOk, greet: "", page: {}, extra: "多余" })).toEqual([
      'fixture zh-Hans ns: missing "page.title"',
      'fixture zh-Hans ns: "greet" placeholders {} ≠ English {name}',
      'fixture zh-Hans ns: "extra" is not in English',
      'fixture zh-Hans ns: "greet" is empty',
    ]);
  });
  it("treats `step_one` with no `step_other` as an ordinary, required key", () => {
    const zh: Partial<typeof zhOk> = { ...zhOk };
    delete zh.step_one;
    expect(check(zh)).toEqual(['fixture zh-Hans ns: missing "step_one"']);
  });
  it("catches a renamed placeholder", () => {
    expect(check({ ...zhOk, greet: "你好，{{who}}" })).toEqual(['fixture zh-Hans ns: "greet" placeholders {who} ≠ English {name}']);
  });
  it("catches a dropped {{count}} outside a plural family", () => {
    expect(check({ count: "数量" }, { count: "Count: {{count}}" }, `ownerT("ns")("count")`))
      .toEqual(['fixture zh-Hans ns: "count" placeholders {} ≠ English {count}']);
  });
  it("compares each plural form on its own: one form dropping a variable is caught", () => {
    expect(check({ ...zhOk, msgs_other: "{{count}} 条消息" })).toEqual(['fixture zh-Hans ns: "msgs_other" placeholders {count} ≠ English {count,name}']);
  });
  it("catches an English `_one` that drops a variable other than count", () => {
    expect(check(zhOk, { ...en, msgs_one: "One message" })).toEqual(['fixture en ns: "msgs_one" placeholders {} ≠ its _other {count,name}']);
  });
  it("catches a plural form the language does not have (Chinese has no `one`)", () => {
    expect(check({ ...zhOk, msgs_one: "{{name}} 发来一条消息" })).toEqual(['fixture zh-Hans ns: "msgs_one" is a "one" form, which zh-Hans does not have']);
  });
  it("catches an empty English text", () => {
    expect(check(zhOk, { ...en, page: { title: " " } })).toEqual(['fixture en ns: "page.title" is empty']);
  });
  it("allows `_zero` in every language (i18next tries it first for count 0), next to an `_other`", () => {
    expect(check({ ...zhOk, msgs_zero: "{{name}} 没有发来消息" }, { ...en, msgs_zero: "No messages from {{name}}" })).toEqual([]);
  });
  it("lets a translation add a `_zero` English does not have, beside English's `_other`", () => {
    expect(check({ ...zhOk, msgs_zero: "{{name}} 没有发来消息" })).toEqual([]);
    expect(check({ ...zhOk, msgs_zero: "没有消息" })).toEqual(['fixture zh-Hans ns: "msgs_zero" placeholders {} ≠ English {count,name}', 'fixture zh-Hans ns: "msgs_zero" placeholders {} ≠ its _other {count,name}']);
    expect(check({ ...zhOk, greet_zero: "零" })).toEqual(['fixture zh-Hans ns: "greet_zero" is not in English']);
  });
  it("catches an English key no source uses", () => {
    expect(check(zhOk, en, `const t = ownerT("ns"); t("greet"); t("step_one");`))
      .toEqual(['fixture en ns: "msgs" is never used', 'fixture en ns: "page.title" is never used']);
  });

  describe("reading which keys are used", () => {
    const two = { a: { title: "A", only_a: "Only A" }, b: { title: "B" } };
    const unused = (text: string, defaultNS?: string) => catalogProblems({ name: "fx", resources: { en: two }, sources: files(text, "tsx"), defaultNS });

    it("does not count the same key in another namespace as used", () => {
      expect(unused(`const t = ownerT("a"); t("title"); t("only_a");`)).toEqual(['fx en b: "title" is never used']);
    });
    it("follows renamed translators, useTranslation, getFixedT, typed parameters and `ns:key`", () => {
      expect(unused(`
        const tr = ownerT("a"); tr("title");
        function C() { const { t } = useTranslation("b"); return t("title"); }
        const g = i18n.getFixedT(null, "a"); g("only_a");
      `)).toEqual([]);
      expect(unused(`function f(t: OwnerT<"a">) { t("title"); t("a:only_a"); t("b:title"); }`)).toEqual([]);
    });
    it("binds the nearest scope's translator: an inner `t` shadows the outer one", () => {
      expect(unused(`const t = ownerT("a"); function g() { const t = ownerT("b"); t("title"); } t("only_a");`)).toEqual(['fx en a: "title" is never used']);
    });
    it("uses defaultNS for an unbound `t`, and reads <Trans i18nKey>", () => {
      expect(unused(`t("title"); const x = <><Trans i18nKey="only_a" /><Trans ns="b" i18nKey="title" /></>;`, "a")).toEqual([]);
    });
    it("needs an `i18n-dynamic` declaration for keys built at runtime", () => {
      expect(unused(`const t = ownerT("a"); t(\`only_\${x}\`); ownerT("b")("title");`)).toEqual([
        'fx: a.tsx:1 builds a key at runtime with no "// i18n-dynamic: ns:prefix*" declaration in its file',
        'fx en a: "title" is never used', 'fx en a: "only_a" is never used',
      ]);
      // Every key used statically does not excuse an undeclared runtime key.
      expect(unused(`const t = ownerT("a"); t("title"); t("only_a"); ownerT("b")("title"); t(key);`)).toEqual([
        'fx: a.tsx:1 builds a key at runtime with no "// i18n-dynamic: ns:prefix*" declaration in its file',
      ]);
      expect(unused(`// i18n-dynamic: a:only_*\n// i18n-dynamic: a:title\nconst t = ownerT("a"); t(\`only_\${x}\`); ownerT("b")("title");`)).toEqual([]);
    });
  });
});

/**
 * `raw()` turns any string into `OwnerText`, so it is the one way past the
 * owner-facing outlets' type check. It is meant for text that is not ours to
 * translate (model output, a person's input, a library's error message), and
 * this list keeps every use visible in review: a new `raw` call, or a new
 * file using it, fails here until the list is updated with it.
 *
 * Map: repo-relative file → how many calls of `raw` it may have. Calls are
 * found in the AST and resolved through the file's imports of
 * src/i18n/index.ts (named, renamed or namespace), not by text matching.
 */
const RAW_ALLOWLIST: Record<string, number> = {
  // The Claude and MCP login links a /login or /mcp login reply carries (URLs from the login flow).
  "src/agent/commands.ts": 2,
  // An MCP server's authorize link, and an elicitation's own message and link (the server's words).
  "src/agent/mcp-auth-prompts.ts": 3,
};

const I18N_MODULE = resolve(import.meta.dirname, "../src/i18n/index.ts");

// Walks every file under src/ (parsed once, with the catalog check above): a few hundred ms here, more on a slow CI runner.
describe("the OwnerText escape hatches in src/", { timeout: 30_000 }, () => {
  const uses = findEscapeHatches(SRC, I18N_MODULE);

  it("raw() is called only where the allowlist says, as many times as it says", () => {
    expect(uses.raw).toEqual(RAW_ALLOWLIST);
  });

  it("nothing casts to OwnerText outside src/i18n/index.ts", () => {
    expect(uses.casts).toEqual([]);
  });
});

describe("the escape-hatch scanner itself", () => {
  const at = (text: string, path = resolve(import.meta.dirname, "../src/agent/fixture.ts")): Source => ({ path, file: "src/agent/fixture.ts", text });
  const scan = (text: string) => findEscapeHatches([at(text)], I18N_MODULE);

  it("counts named, spaced, renamed and namespace calls", () => {
    expect(scan(`import { raw } from "../i18n/index.js"; raw("a"); raw ("b"); raw(\n"c");`).raw).toEqual({ "src/agent/fixture.ts": 3 });
    expect(scan(`import { raw as r, ownerT } from "../i18n/index.js"; r("a");`).raw).toEqual({ "src/agent/fixture.ts": 1 });
    expect(scan(`import * as i18n from "../i18n/index.js"; i18n.raw("a"); i18n.raw ("b");`).raw).toEqual({ "src/agent/fixture.ts": 2 });
  });

  it("ignores a different `raw` (not imported from src/i18n/index.ts) and the word in strings", () => {
    expect(scan(`import { raw } from "../other.js"; raw("a"); const s = "raw(x)"; const o = { raw: (x: string) => x }; o.raw("b");`).raw).toEqual({});
  });

  it("finds casts to OwnerText in both syntaxes", () => {
    expect(scan(`const a = "x" as OwnerText;`).casts).toEqual(["src/agent/fixture.ts"]);
    expect(scan(`const a = "x" as unknown as OwnerText;`).casts).toEqual(["src/agent/fixture.ts"]);
    expect(scan(`const a = <OwnerText>"x";`).casts).toEqual(["src/agent/fixture.ts"]);
    expect(scan(`const a = "x" as string;`).casts).toEqual([]);
  });
});
