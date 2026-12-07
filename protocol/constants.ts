export const PAIR = "arkade:BTC->arkade:BTC-OPTION";
export const RFQ_KIND = 24859;
export const POSITION_KIND = 30078;
export const POSITION_TAG = "sovereign-option";
export const POOL_TAG = "sovereign-pool";
export const HASHPRICE_POOL_TAG = "sovereign-hashprice-position";
export const OPTION_VAULT_V1_PROGRAM_ID = "SovereignOptionVaultV1";
export const OPTION_VAULT_V2_PROGRAM_ID = "SovereignOptionVaultV2";
export const OPTION_VAULT_V3_PROGRAM_ID = "SovereignOptionVaultV3";
export const OPTION_VAULT_PROGRAM_ID = OPTION_VAULT_V2_PROGRAM_ID;
export const SUPPORTED_OPTION_VAULT_PROGRAM_IDS = [
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
] as const;
export const OPTION_INTENT_V1_PROGRAM_ID = "SovereignOptionIntentV1";
export const BATCH_OPTION_INTENT_V1_PROGRAM_ID = "SovereignBatchOptionIntentV1";
export const SUPPORTED_OPTION_INTENT_PROGRAM_IDS = [
  OPTION_INTENT_V1_PROGRAM_ID,
] as const;
export const CLOSE_DEADLINE_PACKET_TYPE = 33;
export const CLOSE_QUOTE_TTL_S = 30;
export const CLOSE_CUTOFF_S = 900; // 15 minutes before expiry (well outside 90s oracle staleness window)
export const DEFAULT_MAX_BUILDER_FEE_BPS = 500; // 5% of option premium default desk cap
export const TOKENIZED_POOL_V1_PROGRAM_ID = "SovereignTokenizedPoolV1";
export const TOKENIZED_POOL_PROGRAM_ID = "SovereignTokenizedPoolV2";
export const SUPPORTED_TOKENIZED_POOL_PROGRAM_IDS = [
  TOKENIZED_POOL_V1_PROGRAM_ID,
  TOKENIZED_POOL_PROGRAM_ID,
] as const;
export const HASHPRICE_POSITION_PROGRAM_ID = "HashpricePositionV1";

// Must match arkd's unilateralExitDelay and be a multiple of 512s for BIP68.
export const EXIT = 2048n;
export const DUST_SATS = 330n;
export const QUOTE_TTL_S = 60;
export const ARK_URL = "https://mutinynet.arkade.sh";
export const EMULATOR_URL = "https://emulator.mutinynet.arkade.sh";
export const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh";

// Strictly bounded so collateral * priceDiff <= 10^18 < signed int64 max (9.22 * 10^18).
export const Q_MAX = 1_000_000_000n; // 10 BTC per vault / unit
export const PRICE_MAX = 1_000_000_000n; // $10,000,000 in USD cents

export const DEFAULT_RELAYS = ["wss://nostr.arkade.sh"];

/**
 * Sovereign option payoff kinds (mirrors contracts/payoffs.ark & contracts/payoffs_v3.ark):
 *   0: BTC/USD Covered Call / Bitcoin Discount Certificate (limit = 0)
 *   1: BTC/USD Inverse Limited Put (limit = 0; implicit floor at strike / 2)
 *   2: Bounded Put Spread (legacy linear-in-BTC; 0 < limit < strike)
 *   3: Bounded Call Spread (linear-in-BTC; strike < limit <= PRICE_MAX)
 *   4: Capped Inverse Put (0 < limit < strike; flat USD floor on [limit, strike])
 *   5: USD-Flat Vertical Call Spread (V3; strike < limit <= PRICE_MAX; flat USD cap above limit)
 *   6: Bounded Inverse Straddle / Strangle (V3; 0 < strike <= limit <= PRICE_MAX; 1x collateral)
 */
export type OptionKind = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/**
 * RFQ intent direction (mirrors contracts/option_intent.ark):
 *   0: Client is option writer (Earn / Covered Call) — locks collateral, desk pays premium
 *   1: Client is option holder (Protect / Buy Put or Call) — locks premium, desk locks collateral
 */
export type OptionSide = 0 | 1;

export const EXPIRY_GRID_S = 300;
export const OPTION_MIN_TENOR_S = 300; // 5m minimum for staging/regtest; production desk enforces daily/weekly/monthly
export const OPTION_MAX_TENOR_S = 180 * 86_400; // 180 days max
export const COLLATERAL_MIN = 10_000n;
export const COLLATERAL_MAX = Q_MAX;
export const DESK_SPREAD_BPS = 1000; // 10% of theoretical option premium default desk spread

export const VOID_AFTER = 86_400n; // 24h after expiry before permissionless refund
// BIP68 512s units: ~6.1h primary response before Tier 2 backup; ~30h (> voidAfter) before Tier 3 2-of-2.
export const FALLBACK_DELAY = 22_016n;
export const FINAL_EXIT_DELAY = 108_032n;
