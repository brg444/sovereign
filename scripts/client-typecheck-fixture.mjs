import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "sovereign-client-fixture-"));

try {
  // Mirror arkade-wallet's tsconfig (`moduleResolution: "bundler"`, `allowImportingTsExtensions` OFF, `strict: true`).
  const pkgDir = path.join(tmp, "node_modules", "@arkade-os");
  mkdirSync(pkgDir, { recursive: true });
  symlinkSync(path.join(root, "dist", "client-pkg"), path.join(pkgDir, "sovereign-client"));
  // Peer dependencies resolve from sovereign's node_modules.
  symlinkSync(path.join(root, "node_modules", "@arkade-os", "sdk"), path.join(pkgDir, "sdk"));
  for (const dep of ["@noble", "@scure", "nostr-tools"]) {
    symlinkSync(path.join(root, "node_modules", dep), path.join(tmp, "node_modules", dep));
  }

  writeFileSync(
    path.join(tmp, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2020",
          lib: ["dom", "dom.iterable", "esnext"],
          strict: true,
          module: "esnext",
          moduleResolution: "bundler",
          isolatedModules: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["consumer.ts"],
      },
      null,
      2,
    ),
  );

  writeFileSync(
    path.join(tmp, "consumer.ts"),
    `import {
  AMOUNTS,
  OPTION_GOLDEN_VECTORS,
  applyUpdate,
  baselineDefaultAddress,
  bindContracts,
  btcUsdCents,
  canForget,
  chanceBeyond,
  classifyError,
  clientAt,
  clientBitcoinAt,
  createSovereignClient,
  earnTerms,
  fetchSurface,
  fillFundingTxidFromPsbt,
  flowTerms,
  fromAnnouncement,
  fromQuote,
  indicativePremium,
  isRfqReady,
  isWatched,
  networkProfile,
  nextStatus,
  notionalOf,
  pkScriptOf,
  premiumRate,
  protectCostRange,
  protectTerms,
  recoverAnnouncement,
  termsOf,
  underwriteTerms,
  valueAt,
  verifiedSignerKey,
  watchRowFor,
  yieldRange,
  type ChainUpdate,
  type FirmQuote,
  type OptionTerms,
  type Position,
  type SettleVaultOutcome,
  type SovereignClient,
  type SovereignClientConfig,
  type SovereignRefusalCode,
} from "@arkade-os/sovereign-client";

const cfg: SovereignClientConfig = {
  network: "bitcoin",
  desks: [{ name: "Sovereign", pubkey: "a".repeat(64) }],
  oraclePubkey: "b".repeat(64),
  backupPubkey: "c".repeat(64),
  storageMode: "memory",
};
const client: SovereignClient = createSovereignClient(cfg);
const ready: boolean = client.rfqReady() && isRfqReady(client.config);
const terms: OptionTerms = earnTerms({ collateral: AMOUNTS[0]!, days: 30, capPct: 15, spotCents: 10_000_000, now: 1_750_000_000 });
const p2: OptionTerms = protectTerms({ notional: AMOUNTS[1]!, days: 30, strikePct: 5, limitPct: 30, spotCents: 10_000_000, now: 1_750_000_000 });
const u2: OptionTerms = underwriteTerms({ collateral: AMOUNTS[1]!, days: 30, strikePct: 10, limitPct: 50, spotCents: 10_000_000, now: 1_750_000_000 });
const f: OptionTerms = flowTerms("cap", { amount: AMOUNTS[0]!, days: 30, near: 15, far: 0 }, 10_000_000, 1_750_000_000);
const val = valueAt(terms, 100_000n, 11_000_000);
const rate = premiumRate(terms, 100_000n, 1_750_000_000);
const prof = networkProfile("bitcoin");
const vecCount: number = OPTION_GOLDEN_VECTORS.length;
void [
  ready, p2, u2, f, val, rate, prof, vecCount,
  applyUpdate, baselineDefaultAddress, bindContracts, btcUsdCents, canForget,
  chanceBeyond, classifyError, clientAt, clientBitcoinAt, fetchSurface,
  fillFundingTxidFromPsbt, fromAnnouncement, fromQuote, indicativePremium,
  isWatched, nextStatus, notionalOf, pkScriptOf, protectCostRange,
  recoverAnnouncement, termsOf, verifiedSignerKey, watchRowFor, yieldRange,
];
export type CheckTypes = [ChainUpdate, FirmQuote, Position, SettleVaultOutcome, SovereignRefusalCode];
`,
  );

  execFileSync(path.join(root, "node_modules", ".bin", "tsc"), ["-p", path.join(tmp, "tsconfig.json"), "--noEmit"], {
    stdio: "inherit",
  });
  console.log("Consumer TypeScript fixture passed cleanly (bundler moduleResolution, no .ts extensions).");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
