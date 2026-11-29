// Standalone client bundle (replaces the SDK's `buildClient`).
//
// Bundles `client/index.html` to `client/dist/` with the same
// production settings the SDK used: minified, NODE_ENV=production,
// Tailwind via bun-plugin-tailwind, assets under `assets/<name>-<hash>.<ext>`.
//
// Bun writes imported assets to `naming.asset` but emits the JS/CSS
// import URL as a bare `./<name>-<hash>.<ext>` — without the `assets/`
// prefix. The browser would then request `/<file>`, which 404s.
// Re-prefix only the bare imported-asset URLs to `./assets/...`
// (idempotent: `./assets/<f>` does not contain `./<f>`).

import { rm, copyFile } from "node:fs/promises";
import { basename } from "node:path";
import tailwindPlugin from "bun-plugin-tailwind";

const ENTRY = "./client/index.html";
const OUTDIR = "./client/dist";

if (typeof Bun === "undefined" || typeof Bun.build !== "function") {
  throw new Error("client/build.mjs must run under Bun");
}

await rm(OUTDIR, { force: true, recursive: true });

const result = await Bun.build({
  entrypoints: [ENTRY],
  outdir: OUTDIR,
  minify: true,
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  naming: {
    asset: "assets/[name]-[hash].[ext]",
    chunk: "assets/[name]-[hash].[ext]",
    entry: "[name].[ext]",
  },
  plugins: [tailwindPlugin],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  throw new Error("client build failed; see logged diagnostics");
}

const assetFiles = result.outputs
  .filter((output) => output.kind === "asset")
  .map((output) => basename(output.path));

for (const output of result.outputs) {
  if (!/\.(js|css|html)$/.test(output.path)) continue;
  let text = await output.text();
  let changed = false;
  for (const name of assetFiles) {
    const bare = `./${name}`;
    if (text.includes(bare)) {
      text = text.split(bare).join(`./assets/${name}`);
      changed = true;
    }
  }
  if (changed) {
    await Bun.write(output.path, text);
  }
}

console.log(`Client built to ${OUTDIR} (${result.outputs.length} outputs)`);

// Copy static SEO files (robots.txt, sitemap.xml) into dist so the
// standalone server serves them at /robots.txt and /sitemap.xml.
for (const name of ["robots.txt", "sitemap.xml"]) {
  await copyFile(`./client/public/${name}`, `${OUTDIR}/${name}`);
}
console.log(`Copied public files to ${OUTDIR}`);
