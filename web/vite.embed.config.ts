import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

/**
 * The embedded room page: the Home page's renderer in ONE file that needs no
 * network (docs/web-ui.md, "Home in an app"). Built after the web UI, into
 * the same folder; served by GET /api/v1/home/page (src/web/home-page.ts).
 */
const PAGE = "home-page.html";
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const sha256 = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/** Only this very script and style run; pictures and the font are `data:`, and nothing is ever fetched. */
function policy(script: string, style: string): string {
  return `default-src 'none'; script-src ${sha256(script)}; style-src ${sha256(style)}; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
}

/** The slim words of embed/i18n.ts in place of the web UI's i18n (React, every catalog), for this page only. */
function roomWords(): Plugin {
  return { name: "tomo-room-words", enforce: "pre", resolveId: (source) => source.endsWith("/i18n/index.js") ? path("./src/home/embed/i18n.ts") : null };
}

/** Puts the script and the style into the page and drops their files. */
function onePage(): Plugin {
  return { name: "tomo-one-page", enforce: "post", generateBundle: { order: "post", handler(_options, bundle) {
    let script = "", style = "";
    for (const [name, file] of Object.entries(bundle)) {
      if (file.type === "chunk") script += file.code;
      else if (name.endsWith(".css")) style += typeof file.source === "string" ? file.source : Buffer.from(file.source).toString("utf8");
      else this.error(`${name} would be a file of its own: the page must need nothing else`);
      delete bundle[name];
    }
    // Inside a <script>, these would end it or start a comment; in JavaScript they only ever stand in strings.
    // So does a raw NUL, which the HTML parser would replace, and the script would no longer match its hash.
    script = script.trim().replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--").replaceAll("\0", "\\x00");
    style = style.trim();
    if (!script || !style || /<\/style/i.test(style)) this.error("the page's script or style is missing or cannot be inlined");
    const html = readFileSync(path("./home-page.html"), "utf8")
      .replace(/(<meta charset[^>]*>)/, (meta) => `${meta}\n<meta http-equiv="content-security-policy" content="${policy(script, style)}">`)
      .replace("</head>", () => `<style>${style}</style>\n</head>`)
      .replace("</body>", () => `<script>${script}</script>\n</body>`);
    this.emitFile({ type: "asset", fileName: PAGE, source: html });
  } } };
}

export default defineConfig({
  root: path("."), publicDir: false,
  plugins: [roomWords(), onePage()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "../dist/web-assets", emptyOutDir: false, target: "es2022", sourcemap: false, chunkSizeWarningLimit: 1500,
    lib: { entry: path("./src/home/embed/main.ts"), formats: ["iife"], name: "tomoHomePage", fileName: () => "home-page.js", cssFileName: "home-page" },
  },
});
