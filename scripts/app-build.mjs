import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the client page into dist/app. The keys the page trusts are fixed here,
 * from the environment, and compiled in:
 *
 *   NETWORK                  mutinynet (default) or bitcoin
 *   SOVEREIGN_DESKS          comma-separated desk Nostr pubkeys, optionally name:pubkey
 *   SOVEREIGN_ORACLE_PUBKEY  64-hex x-only oracle key the vaults must name
 *   SOVEREIGN_BACKUP_PUBKEY  64-hex backup key (required on mainnet; defaults to the emulator's key elsewhere)
 *   RELAYS                   comma-separated relays (default wss://nostr.arkade.sh)
 *   ARK_URL, EMULATOR_URL, EXECUTOR_URL, WALLET_URL, EXPLORER_TX_URL  optional overrides
 *   OUT_DIR                  output folder (default dist/app)
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app");

const HEX64 = /^[0-9a-f]{64}$/;

/** A key given at build time, or a build error that names it. */
function key(name, raw) {
  const value = raw?.trim().toLowerCase() || undefined;
  if (value !== undefined && !HEX64.test(value)) throw new Error(`${name} must be a 64-hex x-only public key`);
  return value;
}

/** The page's trusted keys from the environment. Throws on a malformed or reused key. */
export function appConfig(env = process.env) {
  const list = (raw) => (raw ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const desks = list(env.SOVEREIGN_DESKS).map((item, i) => {
    const at = item.lastIndexOf(":");
    const name = (at > 0 ? item.slice(0, at).trim() : "") || `Desk ${i + 1}`;
    const pubkey = key("SOVEREIGN_DESKS", at >= 0 ? item.slice(at + 1) : item);
    if (!pubkey) throw new Error("SOVEREIGN_DESKS must be a 64-hex x-only public key");
    return { name, pubkey };
  });
  const network = (env.NETWORK || "mutinynet").trim().toLowerCase();
  const oraclePubkey = key("SOVEREIGN_ORACLE_PUBKEY", env.SOVEREIGN_ORACLE_PUBKEY);
  const backupPubkey = key("SOVEREIGN_BACKUP_PUBKEY", env.SOVEREIGN_BACKUP_PUBKEY);
  if (network === "bitcoin" || network === "mainnet") {
    if (!backupPubkey) throw new Error("SOVEREIGN_BACKUP_PUBKEY is required on Bitcoin mainnet");
    if (backupPubkey === oraclePubkey || desks.some((desk) => desk.pubkey === backupPubkey)) {
      throw new Error("SOVEREIGN_BACKUP_PUBKEY must differ from the oracle and desk keys");
    }
  }
  return {
    network,
    desks,
    oraclePubkey,
    backupPubkey,
    relays: list(env.RELAYS),
    arkUrl: env.ARK_URL?.trim() || undefined,
    emulatorUrl: env.EMULATOR_URL?.trim() || undefined,
    executorUrl: env.EXECUTOR_URL?.trim() || undefined,
    walletUrl: env.WALLET_URL?.trim() || undefined,
    explorerTxUrl: env.EXPLORER_TX_URL?.trim() || undefined,
  };
}

export function buildOptions(dist, config) {
  return {
    entryPoints: [path.join(app, "src/main.ts")],
    bundle: true,
    format: "esm",
    outfile: path.join(dist, "app.js"),
    platform: "browser",
    target: "es2022",
    logLevel: "info",
    define: { __SOVEREIGN_APP__: JSON.stringify(config) },
  };
}

/** Copy the page around the bundle, with cache-busting hashes on every asset. */
export function publish(dist) {
  mkdirSync(dist, { recursive: true });
  const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 10);
  cpSync(path.join(app, "boot.js"), path.join(dist, "boot.js"));
  cpSync(path.join(app, "src/brand.css"), path.join(dist, "brand.css"));
  let html = readFileSync(path.join(app, "index.html"), "utf8");
  html = html
    .replace('src="./boot.js"', `src="./boot.js?${hash(path.join(dist, "boot.js"))}"`)
    .replace('href="./brand.css"', `href="./brand.css?${hash(path.join(dist, "brand.css"))}"`)
    .replace('src="./app.js"', `src="./app.js?${hash(path.join(dist, "app.js"))}"`);
  writeFileSync(path.join(dist, "index.html"), html);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = appConfig();
  const isMainnet = config.network === "bitcoin" || config.network === "mainnet";
  if (!config.desks.length || !config.oraclePubkey) {
    console.warn("No SOVEREIGN_DESKS or SOVEREIGN_ORACLE_PUBKEY: the page will show indicative prices only.");
  }
  const dist = process.env.OUT_DIR?.trim() ? path.resolve(process.env.OUT_DIR.trim()) : path.join(root, "dist/app");
  const { default: esbuild } = await import("esbuild");
  await esbuild.build({ ...buildOptions(dist, config), minify: true, sourcemap: !isMainnet });
  publish(dist);
}
