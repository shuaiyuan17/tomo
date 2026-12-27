import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import i18next from "eslint-plugin-i18next";
import reactHooks from "eslint-plugin-react-hooks";

// The seam to the agent runtime (src/runtime/session.ts): only the Claude
// runtime's own modules import the Claude Agent SDK. Everything else under
// src/ reaches a session through RuntimeSession.
const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";
const CLAUDE_SDK_MESSAGE = "The Claude Agent SDK is imported only by the Claude runtime's own modules (see src/runtime/session.ts). Add to the allowlist in eslint.config.js only for a Claude-specific module.";
const CLAUDE_SDK_ALLOWLIST = [
  "src/agent/claude-runtime.ts",
  "src/agent/live-session.ts",
  "src/agent/sdk-options.ts",
  "src/agent/sdk-informational.ts",
  "src/agent/session-rewind.ts",
  "src/agent/mcp-auth-prompts.ts",
  "src/lcm/chain-check.ts",
  "src/lcm/force-summarizer.ts",
  "src/mcp/claude-server.ts",
  "src/memory/verify-session.ts",
  "src/workspace/system-prompt-blocks.ts",
];
// Types only (MCP server configs, and elicitation in the manager's deps): no SDK value.
const CLAUDE_SDK_TYPES_ONLY = [
  "src/agent/live-session-manager-deps.ts",
  // The Claude session's request types and its `tooling` capability (its Query's control requests).
  "src/agent/query-tooling.ts",
  "src/agent/turn-request.ts",
  "src/agent/session-mcp.ts",
  // The in-process server the Claude runtime is handed for a `passSender` MCP server.
  "src/agent/sender-proxy.ts",
  "src/mcp/external-config.ts",
  "src/mcp/oauth.ts",
];

// The OpenCode runtime (src/runtime/opencode/) is not a dependency: nothing
// under src/ imports an @opencode package, not even its types. It is loaded
// at run time, by file URL, in load.ts and nowhere else. Code outside the
// folder reaches it through index.ts (and install.ts, which loads nothing).
const OPENCODE_MESSAGE = "OpenCode is not a dependency of tomo-ai: no @opencode/* import under src/. It is loaded at run time by src/runtime/opencode/load.ts.";
const OPENCODE_DOOR_MESSAGE = "Outside src/runtime/opencode/, import its index.js (or install.js) only.";
const OPENCODE_PACKAGES = { group: ["@opencode/*", "@opencode/*/**"], message: OPENCODE_MESSAGE };
const OPENCODE_INTERNALS = { regex: "(^|/)opencode/(?!index\\.js$|install\\.js$)[^/]+$", message: OPENCODE_DOOR_MESSAGE };
const OPENCODE_FOLDER = "src/runtime/opencode/**";
// src/db/sqlite.ts loads it with `require`, lazily: an import would print Node's
// experimental warning at start and load it for commands that open no database.
const SQLITE = { name: "node:sqlite", message: "Only src/db/sqlite.ts loads node:sqlite: go through it." };
const restrictImports = ({ claude, opencodeInternals }) => ["error", {
  paths: [SQLITE, ...(claude === "allowed" ? [] : [{ name: CLAUDE_SDK, message: CLAUDE_SDK_MESSAGE, allowTypeImports: claude === "types" }])],
  patterns: [
    ...(claude === "allowed" ? [] : [{ group: [`${CLAUDE_SDK}/*`], message: CLAUDE_SDK_MESSAGE, allowTypeImports: claude === "types" }]),
    OPENCODE_PACKAGES,
    ...(opencodeInternals ? [OPENCODE_INTERNALS] : []),
  ],
}];
const DYNAMIC_OPENCODE_PACKAGE = { selector: "ImportExpression[source.value=/^@opencode\\//]", message: OPENCODE_MESSAGE };
const DYNAMIC_OPENCODE_INTERNALS = { selector: "ImportExpression[source.value=/(^|\\/)opencode\\/(?!index\\.js$|install\\.js$)[^\\/]+$/]", message: OPENCODE_DOOR_MESSAGE };

// A browser test waits for what it is waiting for (a locator, `expect.poll`,
// tests/helpers/e2e-box.ts, the held clock in tests/helpers/held-clock.ts),
// not for a time: a fixed sleep as a synchroniser passes on a laptop and fails
// on a loaded CI runner. A wait that must be a time (a window in which nothing
// may happen, a press held past a threshold) says why on its line or the line
// above: `// wait-ok: <reason>`. docs/flaky-tests.md.
const e2eWaits = {
  rules: {
    "no-bare-wait": {
      meta: { type: "problem", schema: [], messages: { bare: "Wait on the condition, not a time; a wait that must be a time says why: `// wait-ok: <reason>` (docs/flaky-tests.md)." } },
      create(context) {
        const comments = context.sourceCode.getAllComments().filter((c) => /\bwait-ok:\s*\S/.test(c.value));
        return {
          "CallExpression[callee.property.name='waitForTimeout']"(node) {
            const { start, end } = node.loc;
            if (!comments.some((c) => c.loc.start.line <= end.line && c.loc.end.line >= start.line - 1)) context.report({ node, messageId: "bare" });
          },
        };
      },
    },
  },
};

// A unit test does not hold a duration under a budget in ms: a loaded runner
// overshoots it. "Returned before X" is an order (a flag X sets, read when the
// call returns), a wait is on a fake clock, and "linear" compares two sizes
// (tests/helpers/growth.ts). A bound that must be a time says why in a
// `// wait-ok: <reason>` comment: at the end of its line, or alone on the line
// above. Flags an elapsed time (a clock read minus anything, `process.hrtime(t)`,
// or a variable holding one) under an upper bound: `toBeLessThan(OrEqual)`,
// `.not.toBeGreaterThan(OrEqual)`, or `expect(elapsed < n)`. A lower bound is
// left alone, since load only lengthens a wait. docs/flaky-tests.md.
const isMember = (node, object, property) => node?.type === "MemberExpression" && node.property.name === property
  && (typeof object === "string" ? node.object.name === object : object(node.object));
const isClockRead = (node) => node?.type === "CallExpression" && (isMember(node.callee, "Date", "now") || isMember(node.callee, "performance", "now")
  || isMember(node.callee, (o) => isMember(o, "process", "hrtime"), "bigint") || (isMember(node.callee, "process", "hrtime") && node.arguments.length === 0));
const UPPER = /^toBeLessThan(OrEqual)?$/, LOWER = /^toBeGreaterThan(OrEqual)?$/;
const unitClock = {
  rules: {
    "no-elapsed-budget": {
      meta: { type: "problem", schema: [], messages: { budget: "A duration under a budget in ms is what a loaded runner overshoots: assert an order, use a fake clock or compare two sizes; a bound that must be a time says why: `// wait-ok: <reason>` (docs/flaky-tests.md)." } },
      create(context) {
        const { sourceCode } = context;
        // A comment at the end of a line excuses that line; one alone on its line excuses the next.
        const excused = new Set(sourceCode.getAllComments().filter((c) => /\bwait-ok:\s*\S/.test(c.value)).map((c) => {
          const before = sourceCode.getTokenBefore(c, { includeComments: false });
          return before && before.loc.end.line === c.loc.start.line ? c.loc.start.line : c.loc.end.line + 1;
        }));
        const values = (node) => {
          for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
            const variable = scope.set.get(node.name);
            if (variable) return [...variable.defs.map((d) => d.type === "Variable" ? d.node.init : undefined), ...variable.references.map((r) => r.writeExpr)].filter(Boolean);
          }
          return [];
        };
        const isClock = (node) => isClockRead(node) || (node?.type === "Identifier" && values(node).some(isClockRead));
        const isElapsed = (node, seen = new Set()) => {
          if (!node) return false;
          if (node.type === "BinaryExpression") return (node.operator === "-" && isClock(node.left)) || (node.operator === "/" && isElapsed(node.left, seen));
          if (node.type === "MemberExpression") return isElapsed(node.object, seen);
          if (node.type === "CallExpression") return (isMember(node.callee, "process", "hrtime") && node.arguments.length > 0)
            || (node.callee.type === "Identifier" && node.callee.name === "Number" && isElapsed(node.arguments[0], seen));
          if (node.type !== "Identifier" || seen.has(node.name)) return false;
          seen.add(node.name);
          return values(node).some((value) => isElapsed(value, seen));
        };
        const report = (node) => {
          for (let line = node.loc.start.line; line <= node.loc.end.line; line++) if (excused.has(line)) return;
          context.report({ node, messageId: "budget" });
        };
        return {
          "CallExpression[callee.type='Identifier'][callee.name='expect']"(expectCall) {
            const [measured] = expectCall.arguments;
            if (measured?.type === "BinaryExpression" && ((["<", "<="].includes(measured.operator) && isElapsed(measured.left))
              || ([">", ">="].includes(measured.operator) && isElapsed(measured.right)))) return report(expectCall.parent.parent ?? expectCall);
            if (!isElapsed(measured)) return;
            let member = expectCall.parent, negated = false;
            if (member?.type === "MemberExpression" && member.property.name === "not") { negated = true; member = member.parent; }
            if (member?.type !== "MemberExpression" || member.parent?.type !== "CallExpression") return;
            if ((negated ? LOWER : UPPER).test(member.property.name)) report(member.parent);
          },
        };
      },
    },
  },
};

const NO_UNSAFE_ANY = {
  "@typescript-eslint/no-unsafe-assignment": "error",
  "@typescript-eslint/no-unsafe-member-access": "error",
  "@typescript-eslint/no-unsafe-call": "error",
  "@typescript-eslint/no-unsafe-return": "error",
  "@typescript-eslint/no-unsafe-argument": "error",
};

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ["dist/", "node_modules/"],
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  // Test doubles stand in for SDK and runtime objects with `any`.
  {
    files: ["tests/**/*.{ts,tsx}"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  // Violations that predate the rule are listed in eslint-suppressions.json, which may only shrink.
  {
    files: ["tests/e2e/**/*.ts", "tests/helpers/**/*.ts"],
    plugins: { "e2e-waits": e2eWaits },
    rules: { "e2e-waits/no-bare-wait": "error" },
  },
  {
    files: ["tests/**/*.test.{ts,tsx}"],
    plugins: { "unit-clock": unitClock },
    rules: { "unit-clock/no-elapsed-budget": "error" },
  },
  // Shipped code only (tests are not type-linted: the cost is not worth it
  // there). Violations that predate a rule are listed in eslint-suppressions.json,
  // which may only shrink: fix one and `npm run lint` asks for its entry to go
  // (`npm run lint:prune`).
  {
    files: ["src/**/*.ts", "web/src/**/*.{ts,tsx}"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      // A promise nobody awaits loses its rejection, and with it the error.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "max-lines": ["error", { max: 800, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 150, skipBlankLines: true, skipComments: true }],
      // Paths through one function: each `if`, loop, `case`, `&&`, `||`, `??`, `?.`, `?:` and
      // default value adds one. Past this a function is several, and no test walks them all.
      complexity: ["error", 25],
      // A switch with no `default` names every member of its union, so a new member is a
      // question at each such switch, at lint time. One with a `default` has answered it.
      "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
    },
  },
  // No `any` in shipped code: a parsed line or a field of the wrong type is
  // checked, not trusted. src/agent/ is left out (bar the rewind, which reads
  // a transcript): with it these rules run out of a 3 GB heap.
  { files: ["src/**/*.ts"], ignores: ["src/agent/**"], rules: NO_UNSAFE_ANY },
  { files: ["src/agent/session-rewind.ts"], rules: NO_UNSAFE_ANY },
  {
    files: ["src/**/*.ts"],
    ignores: [...CLAUDE_SDK_ALLOWLIST, ...CLAUDE_SDK_TYPES_ONLY, OPENCODE_FOLDER],
    rules: { "@typescript-eslint/no-restricted-imports": restrictImports({ claude: "none", opencodeInternals: true }) },
  },
  {
    files: CLAUDE_SDK_TYPES_ONLY,
    rules: { "@typescript-eslint/no-restricted-imports": restrictImports({ claude: "types", opencodeInternals: true }) },
  },
  {
    files: CLAUDE_SDK_ALLOWLIST,
    rules: { "@typescript-eslint/no-restricted-imports": restrictImports({ claude: "allowed", opencodeInternals: true }) },
  },
  // Inside the folder the modules import each other; the Claude SDK and the
  // @opencode packages stay out, and only load.ts has a dynamic import.
  {
    files: [OPENCODE_FOLDER],
    rules: { "@typescript-eslint/no-restricted-imports": restrictImports({ claude: "none", opencodeInternals: false }) },
  },
  {
    files: ["src/**/*.ts"],
    ignores: [OPENCODE_FOLDER],
    rules: { "no-restricted-syntax": ["error", DYNAMIC_OPENCODE_PACKAGE, DYNAMIC_OPENCODE_INTERNALS] },
  },
  {
    files: [OPENCODE_FOLDER],
    ignores: ["src/runtime/opencode/load.ts"],
    rules: { "no-restricted-syntax": ["error", { selector: "ImportExpression", message: "Only load.ts imports at run time: it is where the OpenCode runtime is loaded, and where its folders are fixed." }] },
  },
  {
    files: ["src/runtime/opencode/load.ts"],
    rules: { "no-restricted-syntax": ["error", DYNAMIC_OPENCODE_PACKAGE] },
  },
  // The agent's parts are consts in build order: a part reaches only those
  // above it, a later one only through a named port. `variables` also flags a
  // later const read inside a closure, which the compiler lets through.
  {
    files: ["src/agent/agent-parts.ts"],
    rules: {
      "@typescript-eslint/no-use-before-define": ["error", { functions: false, classes: true, variables: true, typedefs: false, ignoreTypeReferences: true }],
      // The composition root is one flat list of constructions whose order the
      // rule above checks; splitting it would need parameter plumbing between parts.
      "max-lines-per-function": "off",
    },
  },
  // The two classic hook rules only. The plugin's v7 React Compiler rules
  // (refs, set-state-in-effect, purity, ...) are left off: the web UI does not
  // use the Compiler, and those rules mostly flag code it could not optimise.
  {
    files: ["web/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
  // The web UI's copy goes through its catalogs (web/src/i18n/). Mode "all":
  // every string literal and template in web/src, inside JSX or not, except
  // what cannot be copy: strings with no capital letter (class names, keys,
  // event names, CSS), file names, symbols, and the arguments and
  // properties listed below.
  {
    files: ["web/src/**/*.{ts,tsx}"],
    ignores: ["web/src/i18n/**"],
    plugins: { i18next },
    rules: {
      "i18next/no-literal-string": ["error", {
        mode: "all",
        "should-validate-template": true,
        "jsx-attributes": { include: ["title", "aria-label", "aria-description", "aria-valuetext", "aria-roledescription", "placeholder", "alt", "label", "what", "note", "aside", "heading", "top", "footer", "meta", "empty", "header"] },
        // Symbols, numbers and the brand are not copy.
        words: { exclude: ["[^A-Z]*", "[\\w.-]+\\.[a-z]{1,5}", "[0-9!-/:-@[-`{-~\\s·…→↓×−–—•]+", "[A-Z_-]+", "tomo", "Tomo", "OAuth"] },
        // Arguments that are options or class names, not copy.
        callees: { exclude: ["i18n(ext)?", "t", "require", "addEventListener", "removeEventListener", "getElementById", "includes", "indexOf", "endsWith", "startsWith",
          "cn", "cva", "toolIcon", "message", "channelLabel", "formatter", "Error", "Date", "Date.parse", "xhr.open", "formatNumber", "formatDate", "formatUnit", "formatRelative", "querySelector", "setAttribute", "useTranslation", "useResource", "api", "mutate"] },
        "object-properties": { exclude: ["[A-Z_-]+", "style", "dateStyle", "timeStyle", "role", "status", "state", "kind", "sessionId", "type", "behavior", "block", "unit", "unitDisplay", "notation", "currency", "currencyDisplay", "transform"] },
      }],
    },
  },
);
