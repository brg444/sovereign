import type { OptionKind, OptionSide } from "../protocol/constants.ts";
import type { NetworkId } from "../protocol/network.ts";

export type GoldenOptionVector = {
  name: string;
  network: NetworkId;
  side: OptionSide;
  kind: OptionKind;
  strike: string;
  limit: string;
  collateral: string;
  premium: string;
  programId: string;
  expiry: number;
  deadline: number;
  exit: string;
  voidAfter: string;
  fallbackDelay: string;
  finalExitDelay: string;
  hrp: string;
  serverKeyHex: string;
  emulatorKeyHex: string;
  writerPkHex: string;
  holderPkHex: string;
  oraclePkHex: string;
  backupPkHex: string;
  expected: {
    intentAddress: string;
    vaultAddress: string;
    userPkScript: string;
    vaultPkScript: string;
  };
};

/**
 * Deterministic derivation vectors checked in consumer CI to guard against silent
 * `@arkade-os/sdk` contract/exit script drift across wallet dependency overrides.
 */
export const OPTION_GOLDEN_VECTORS: readonly GoldenOptionVector[] = [
  {
    name: "mainnet_earn_covered_call_k0",
    network: "bitcoin",
    side: 0,
    kind: 0,
    strike: "11500000",
    limit: "0",
    collateral: "10000000",
    premium: "150000",
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes99k9wl0mn0v90rz6c74wwmvj60qxlgd0xtra5srmnwfa34jhq336d5hfe",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtespj5ey2pcc754w6kt0e6g45ryp8wy6pmd757d4sxtmlk4uwmmhyd4cdxwk",
      userPkScript: "51207a45586476e2e245f0e5ab5245f2e71ec6926d7536db9def4c0758149a1d3e64",
      vaultPkScript: "51200654c9141c63d4abb565bf3a45683204ee2683b6fa9e6d6065eff6af1dbddc8d",
    },
  },
  {
    name: "mainnet_earn_downside_k4",
    network: "bitcoin",
    side: 0,
    kind: 4,
    strike: "9000000",
    limit: "6300000",
    collateral: "10000000",
    premium: "240000",
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes2e0ar2cgrvdr8sp8gwlk3d0sq4zedum4f3l38t0jl6vcu6xwzlac5s7t8",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte353f936gg2e5af5jpmtk8lt369fy5zaqcde5cnmwasdhz5s8gyk97rp76f",
      userPkScript: "51207a45586476e2e245f0e5ab5245f2e71ec6926d7536db9def4c0758149a1d3e64",
      vaultPkScript: "5120d2292c74842b34ea6920ed763fd71d1524a0ba0c3734c4f6eec1b715207412c5",
    },
  },
  {
    name: "mainnet_protect_capped_put_k4",
    network: "bitcoin",
    side: 1,
    kind: 4,
    strike: "9500000",
    limit: "6650000",
    collateral: "4285715",
    premium: "180000",
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtesjyxwj2rc95mq4hey0f7znnjr5glzu4wr7vcln8v8kdsl0la4ecunxns5d",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtesdkqgwm60rrgjlqdn0uxzd0rcrxvlksdhxavm59k7tdctd940vnvluhq0j",
      userPkScript: "5120eced63fed1d07efb734e3851edc7d48606a55e89eb33db14c105c972eeebd659",
      vaultPkScript: "512036c043b7a78c6897c0d9bf86135e3c0cccfda0db9bacdd0b6f2db85b4b57b26c",
    },
  },
  {
    name: "mutinynet_protect_limited_put_k1",
    network: "mutinynet",
    side: 1,
    kind: 1,
    strike: "9000000",
    limit: "0",
    collateral: "10000000",
    premium: "220000",
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "2048",
    voidAfter: "86400",
    fallbackDelay: "22016",
    finalExitDelay: "108032",
    hrp: "tark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes9havj65wpm23g20uvcts5d3jn99rxgdxrpcqp8nkdcrglzq3c40q2ndqf",
      vaultAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtesllvxy9hfxxxjhuw7h43gppczcegd63nkls8gsunhm9t84ee64fs34nnem",
      userPkScript: "512086efa006817e00af4a34ba2ddd5440eae71e36bc85a608c19e15cbbe806a1574",
      vaultPkScript: "51207fec310b7498c695f8ef5eb140438163286ea33b7e0744393becab3d739d5530",
    },
  },
  {
    name: "mutinynet_upside_call_spread_k3",
    network: "mutinynet",
    side: 1,
    kind: 3,
    strike: "10500000",
    limit: "13650000",
    collateral: "2307693",
    premium: "110000",
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "2048",
    voidAfter: "86400",
    fallbackDelay: "22016",
    finalExitDelay: "108032",
    hrp: "tark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3h48596gf9tz8qrhza52q25n0u6je5s0s0y3zr8xu439y4jzxc4kpwh2pv",
      vaultAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3gdtzzx082vcu09x7z5z08mu3yh0p4p9tjyfhe000dw4knewnzjgr5evrn",
      userPkScript: "512086efa006817e00af4a34ba2ddd5440eae71e36bc85a608c19e15cbbe806a1574",
      vaultPkScript: "5120a1ab108cf3a998e3ca6f0a8279f7c892ef0d4255c889be5ef7b5d5b4f2e98a48",
    },
  },
  {
    name: "mutinynet_legacy_put_spread_v1_k2",
    network: "mutinynet",
    side: 1,
    kind: 2,
    strike: "9500000",
    limit: "7600000",
    collateral: "2500000",
    premium: "125000",
    programId: "SovereignOptionVaultV1",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "2048",
    voidAfter: "86400",
    fallbackDelay: "22016",
    finalExitDelay: "108032",
    hrp: "tark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3lzuetdtyasjqhu7thyu4wgmn67caj8wpc8k22jwkpj362kluayvjcj2y0",
      vaultAddress: "tark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3wtgaxmsme85l9mlcdnmq0j2afcjaawxqafvppclq4kkwh85jj8x0wtz2v",
      userPkScript: "512086efa006817e00af4a34ba2ddd5440eae71e36bc85a608c19e15cbbe806a1574",
      vaultPkScript: "5120b968e9b70de4f4f977fc367b03e4aea712ef5c60752c0871f056d675cf4948e6",
    },
  },
  {
    name: "mainnet_v3_usd_flat_call_spread_k5",
    network: "bitcoin",
    side: 1,
    kind: 5,
    strike: "10000000",
    limit: "12000000",
    collateral: "10000000",
    premium: "450000",
    programId: "SovereignOptionVaultV3",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtesngacgpeejxyzjapnqjse6v2f6e30e2mglqcuvc82qf7xjv5m2xzlx0tu4",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtesf7rehuvvfrznyam9lt7ex092pptq3zlsel2jd77q344rz7frhjwrk2lm2",
      userPkScript: "5120eced63fed1d07efb734e3851edc7d48606a55e89eb33db14c105c972eeebd659",
      vaultPkScript: "512027c3cdf8c62462993bb2fd7ec99e55042b0445f867ea937de046b518bc91de4e",
    },
  },
  {
    name: "mainnet_v3_strangle_k6",
    network: "bitcoin",
    side: 0,
    kind: 6,
    strike: "8500000",
    limit: "11500000",
    collateral: "10000000",
    premium: "620000",
    programId: "SovereignOptionVaultV3",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3tuvup0de7gvj7ac528k2a5ez5k83dstlgdzx0kqzvldce3zt0szzm68kx",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes6nlrna09mgzdgq7cedqww6mvprezxvx5swv5ddasdsqfnvkhw2zxfnqc3",
      userPkScript: "51207a45586476e2e245f0e5ab5245f2e71ec6926d7536db9def4c0758149a1d3e64",
      vaultPkScript: "51206a7f1cfaf2ed026a01ec65a073b5b6047911986a41cca35bd836004cd96bb942",
    },
  },
];

export type GoldenBuilderFeeVector = GoldenOptionVector & {
  intentPremium: string;
  feeBps: number;
};

/** `OptionIntentV1` builder-fee derivation vectors (`vault.premium` stays unchanged while `intentPremium = premium ∓ fee`). */
export const BUILDER_FEE_GOLDEN_VECTORS: readonly GoldenBuilderFeeVector[] = [
  {
    name: "mainnet_v2_builder_fee_side0_100bps",
    network: "bitcoin",
    side: 0,
    kind: 0,
    strike: "11500000",
    limit: "0",
    collateral: "10000000",
    premium: "150000",
    intentPremium: "148500",
    feeBps: 100,
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte300ahdepvmw7emehlmncffhgdsump5jmy98uvje2qexfwf4923zqsrgqqa",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtespj5ey2pcc754w6kt0e6g45ryp8wy6pmd757d4sxtmlk4uwmmhyd4cdxwk",
      userPkScript: "51207a45586476e2e245f0e5ab5245f2e71ec6926d7536db9def4c0758149a1d3e64",
      vaultPkScript: "51200654c9141c63d4abb565bf3a45683204ee2683b6fa9e6d6065eff6af1dbddc8d",
    },
  },
  {
    name: "mainnet_v2_builder_fee_side1_100bps",
    network: "bitcoin",
    side: 1,
    kind: 0,
    strike: "11500000",
    limit: "0",
    collateral: "10000000",
    premium: "150000",
    intentPremium: "151500",
    feeBps: 100,
    programId: "SovereignOptionVaultV2",
    expiry: 1798444800,
    deadline: 1796000000,
    exit: "605184",
    voidAfter: "86400",
    fallbackDelay: "605184",
    finalExitDelay: "691200",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    writerPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    holderPkHex: "e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13",
    oraclePkHex: "2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4",
    backupPkHex: "fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte3gmkne2u0rchwmrfqlqxqeud2xvvh4p6n6tz9kepyarv0scqnklvwu8auw",
      vaultAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtespj5ey2pcc754w6kt0e6g45ryp8wy6pmd757d4sxtmlk4uwmmhyd4cdxwk",
      userPkScript: "5120eced63fed1d07efb734e3851edc7d48606a55e89eb33db14c105c972eeebd659",
      vaultPkScript: "51200654c9141c63d4abb565bf3a45683204ee2683b6fa9e6d6065eff6af1dbddc8d",
    },
  },
];

export type GoldenBatchVector = {
  name: string;
  hrp: string;
  serverKeyHex: string;
  emulatorKeyHex: string;
  userPkHex: string;
  userPkScript: string;
  userDeposit: string;
  userPayout: string;
  legs: ReadonlyArray<{ vaultPkScript: string; collateral: string }>;
  deadline: number;
  exit: string;
  expected: { intentAddress: string; intentPkScript: string };
};

export const BATCH_GOLDEN_VECTORS: readonly GoldenBatchVector[] = [
  {
    name: "mainnet_batch_v1_2leg_v3_credit",
    hrp: "ark",
    serverKeyHex: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    emulatorKeyHex: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    userPkHex: "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
    userPkScript: "51207a45586476e2e245f0e5ab5245f2e71ec6926d7536db9def4c0758149a1d3e64",
    userDeposit: "10000000",
    userPayout: "170000",
    legs: [
      { vaultPkScript: "51206a7f1cfaf2ed026a01ec65a073b5b6047911986a41cca35bd836004cd96bb942", collateral: "10000000" },
      { vaultPkScript: "512027c3cdf8c62462993bb2fd7ec99e55042b0445f867ea937de046b518bc91de4e", collateral: "10000000" },
    ],
    deadline: 1796000000,
    exit: "605184",
    expected: {
      intentAddress: "ark1qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqte309pg2khdptjetpq733e7fcjxxaam8a6v9hvfr79wr8ycczhrtmz2y2fsz",
      intentPkScript: "5120bca142ad768572cac20f4639f271231bbdd9fba616ec48fc570ce4c60571af62",
    },
  },
];

/** Cross-language Go↔TS `ArkadeTapSighash` digests over real `buildOptionClose()` PSBTs (`H3`). */
export const CLOSE_SIGHASH_GOLDEN_DIGESTS = {
  v2NoPacket33: "ae6b26ebe8a4a2ea0aff5fcef64d3464ec3e1a7e8ca6d69e0a30baaf17dd8324",
  v3WithPacket33: "6217eb95dc6b277fc29ba12d40c5e3aa2b361b2caa5df3634543ca887a359ed6",
} as const;
