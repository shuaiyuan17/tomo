import { expect, it } from "vitest";
import { testKind } from "../scripts/typecheck-tests.mjs";

// Which settings `npm run typecheck:tests` checks a test file with.
it.each([
  ["browser", `import { x } from "../web/src/x.js";\nimport type { P } from "../src/web/protocol.js";`],
  ["browser", `const { x } = await import("../web/src/x.js");`],
  ["backend", `import { x } from "../src/web/http.js";\nimport { h } from "./helpers/h.js";`],
  ["mixed", `import { x } from "../web/src/x.js";\nimport { y } from "../src/y.js";`],
  ["mixed", `import { x } from "../../web/src/x.js";\nimport { h } from "../helpers/h.js";`],
])("%s: %j", (kind, source) => {
  expect(testKind(source)).toBe(kind);
});
