import { DEFAULT_RELAYS } from "../../protocol/constants.ts";
import { networkProfile } from "../../protocol/network.ts";

/**
 * Keys this page trusts, fixed at build time (scripts/app-build.mjs reads them
 * from the environment). A quote naming any other desk, oracle or backup key is
 * dropped before the client sees a price, so these are the page's security
 * boundary rather than preferences.
 */
type AppConfig = {
  network?: string;
  desks?: { name: string; pubkey: string }[];
  oraclePubkey?: string;
  backupPubkey?: string;
  relays?: string[];
  arkUrl?: string;
  emulatorUrl?: string;
  executorUrl?: string;
  walletUrl?: string;
  explorerTxUrl?: string;
};

declare const __SOVEREIGN_APP__: AppConfig | null | undefined;

const raw: AppConfig = typeof __SOVEREIGN_APP__ !== "undefined" && __SOVEREIGN_APP__ ? __SOVEREIGN_APP__ : {};

const HEX64 = /^[0-9a-f]{64}$/;

function hex64(value: string | undefined): string | null {
  const clean = value?.trim().toLowerCase() ?? "";
  return HEX64.test(clean) ? clean : null;
}

export const CONFIG = {
  network: raw.network?.trim() || "mutinynet",
  desks: (raw.desks ?? []).flatMap((desk) => {
    const pubkey = hex64(desk.pubkey);
    return pubkey ? [{ name: desk.name?.trim() || pubkey.slice(0, 8), pubkey }] : [];
  }),
  oraclePubkey: hex64(raw.oraclePubkey),
  backupPubkey: hex64(raw.backupPubkey),
  relays: raw.relays?.length ? raw.relays : DEFAULT_RELAYS,
  arkUrl: raw.arkUrl?.trim() || "",
  emulatorUrl: raw.emulatorUrl?.trim() || "",
  executorUrl: raw.executorUrl?.trim() ?? "",
  walletUrl: raw.walletUrl?.trim() || "",
  explorerTxUrl: raw.explorerTxUrl?.trim() || "",
};

/** The page can ask for firm prices only with a pinned desk, oracle, and (on mainnet) backup key. */
export function rfqReady(): boolean {
  const isMainnet = networkProfile(CONFIG.network).isMainnet;
  return CONFIG.desks.length > 0 && CONFIG.oraclePubkey !== null && (!isMainnet || CONFIG.backupPubkey !== null);
}
