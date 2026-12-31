import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { CompressedAssets } from "../dist/web/static-assets.js";

// Outside assets/ so neither the public file route nor kept-assets picks these up.
const root = "dist/web-assets";
const files = ["index.html", "home-page.html", ...(await readdir(join(root, "assets"))).map((name) => `assets/${name}`)];
await Promise.all(files.map(async (name) => {
  const bytes = await readFile(join(root, name));
  if (!CompressedAssets.compressible(name.split(".").pop(), bytes.length)) return;
  const hash = createHash("sha256").update(bytes).digest("hex");
  const packed = await promisify(brotliCompress)(bytes, { params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
  } });
  await writeFile(join(root, hash + ".br"), packed);
}));
