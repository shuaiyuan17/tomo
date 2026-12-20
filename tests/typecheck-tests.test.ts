import { expect, it } from "vitest";
import { testKind } from "../scripts/typecheck-tests.mjs";

// Which settings `npm run typecheck:tests` checks a test file with.
it.each([
  ["browser", `import { x } from "../web/src/x.js";\nimport type { P } from "../src/web/protocol.js";`],
  ["browser", `const { x } = await import("../web/src/x.js");`],
  ["backend", `import { x } from "../src/web/http.js";\nimport { h } from "./helpers/h.js";`],
  ["mixed", `import { x } from "../web/src/x.js";\nimport { y } from "../src/y.js";`],
  ["mixed", `import { x } from "../../web/src/x.js";\nimport { h } from "../helpers/h.js";`],
  // Server code that never reaches the server's i18next declaration shares the browser's program.
  ["browser", `import { x } from "../web/src/x.js";\nimport { homeSceneSchema } from "../src/home/scene.js";`],
  ["mixed", `import { x } from "../web/src/x.js";\nimport { WebChannel } from "../src/channels/web.js";`],
  // Only imports count, not a path in a string or a comment.
  ["backend", `const page = "../web/src/x.js";`],
  ["browser", `import { x } from "../web/src/x.js";\n// as "../src/channels/web.js" sends it`],
])("%s: %j", (kind, source) => {
  expect(testKind(source)).toBe(kind);
});
