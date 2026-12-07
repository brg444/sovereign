import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appConfig } from "./app-build.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builderDir = path.join(root, "builder");

export function builderBuildOptions(dist, config) {
  return {
    entryPoints: [path.join(builderDir, "src/main.ts")],
    bundle: true,
    format: "esm",
    outfile: path.join(dist, "builder.js"),
    platform: "browser",
    target: "es2022",
    logLevel: "info",
    define: { __SOVEREIGN_BUILDER__: JSON.stringify(config) },
  };
}

export function publishBuilder(dist) {
  mkdirSync(dist, { recursive: true });
  const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 10);
  cpSync(path.join(builderDir, "src/theme.css"), path.join(dist, "theme.css"));
  let html = readFileSync(path.join(builderDir, "index.html"), "utf8");
  html = html
    .replace('href="./theme.css"', `href="./theme.css?${hash(path.join(dist, "theme.css"))}"`)
    .replace('src="./builder.js"', `src="./builder.js?${hash(path.join(dist, "builder.js"))}"`);
  writeFileSync(path.join(dist, "index.html"), html);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const base = appConfig();
  const config = {
    ...base,
    apiUrl: process.env.SOVEREIGN_API_URL?.trim() || undefined,
  };
  const isMainnet = config.network === "bitcoin" || config.network === "mainnet";
  const dist = process.env.OUT_DIR?.trim()
    ? path.resolve(process.env.OUT_DIR.trim())
    : path.join(root, "dist/builder");
  const { default: esbuild } = await import("esbuild");
  await esbuild.build({ ...builderBuildOptions(dist, config), minify: true, sourcemap: !isMainnet });
  publishBuilder(dist);
  console.log(`Built builder terminal -> ${path.relative(root, dist)}`);
}
