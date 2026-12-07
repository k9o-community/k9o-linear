/**
 * Builds the Console iframe into static/iframe/console/ (the manifest's `console.iframe_path`), and copies the
 * OpenAPI spec and migrations to the bundle root, as the platform reads them from there.
 */
import { cpSync, rmSync } from "node:fs";

rmSync("./static", { recursive: true, force: true });

const started = Date.now();
const outcome = await Bun.build({ entrypoints: ["./index.html"], outdir: "./static/iframe/console/", target: "browser", minify: true });
if (!outcome.success) {
  console.error("[linear] iframe build failed:", outcome.logs);
  process.exit(1);
}

cpSync("./openapi.yaml", "./static/openapi.yaml");
cpSync("./migrations", "./static/migrations", { recursive: true });
console.log(`[linear] built ${outcome.outputs.length} files in ${Date.now() - started}ms`);
