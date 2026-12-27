// Persistent-market Stage 9 (S9-02): authored replacement-coin pool.
//
// When a coin permanently dies (S9-01 ownership), a NEW coin identity may
// later enter the market (S9-03 ownership). This module is the SINGLE
// source of truth for:
//   * the authored replacement roster (stable order, unique coin_ids);
//   * the configurable replacement delay and target active-market size;
//   * load-time validation (mandatory explicit archetype; no silent MOON
//     or any other default; historical coin_id values never reused).
//
// Pure and deterministic: no database, no Math.random, no Date.now, no
// environment reads. Validation happens at module load for the defaults
// and again whenever callers pass an override. This module never inserts
// coins and never schedules runtime replacement — S9-03 consumes the
// exported helpers to pick the next unused authored definition and apply
// the configured delay.
//
// Migration 029 is NOT required: the roster lives as authored config (like
// simulationConfig / botConfig). Identity uniqueness is enforced against
// the reserved historical set (canonical 1..10 + retired legacy 11..13)
// plus any additional historicalIds the caller supplies at validation time.

const { MARKET_ARCHETYPES, GAMEPLAY_ROSTER } = require('./marketDomain');

// Exact archetype vocabulary — same keys as MARKET_ARCHETYPES / ARCHETYPE_RISK.
const VALID_ARCHETYPE_IDS = Object.freeze(Object.keys(MARKET_ARCHETYPES));

const HOUR_MS = 60 * 60 * 1000;

// Historical identities that MUST never be reused as replacements.
// Live canonical ids are derived from GAMEPLAY_ROSTER (currently 1..10).
// Retired legacy seed-only coins (migration 014) are not on that roster
// and remain reserved explicitly. Caller-supplied historicalIds are
// ADDITIVE to this baseline — they never replace it.
const LEGACY_RETIRED_COIN_IDS = Object.freeze([11, 12, 13]);
const HISTORICAL_RESERVED_COIN_IDS = Object.freeze(
  Array.from(new Set([
    ...GAMEPLAY_ROSTER.keys(),
    ...LEGACY_RETIRED_COIN_IDS
  ])).sort((a, b) => a - b)
);

// Authored replacement definitions. coin_ids start at 101 so they never
// collide with historical 1..13 and leave room for any intervening ids.
// Stable array order is the consumption order for peekNextReplacement.
// Distribution mirrors the live roster (~two of each core archetype, with
// extra DEGEN/RUG wildcards so deaths can be refilled without recycling).
const AUTHORED_REPLACEMENT_ROSTER = Object.freeze([
  Object.freeze({
    coinId: 101,
    name: 'PulseLedger',
    symbol: 'PLD',
    description: 'Authored ZIP replacement — short-cycle bread-and-butter coin.',
    startingPrice: 0.12,
    marketCap: 8000,
    circulatingSupply: 4000,
    founder: 'Stage9 Authored',
    archetype: 'ZIP'
  }),
  Object.freeze({
    coinId: 102,
    name: 'NanoForge',
    symbol: 'NFR',
    description: 'Authored ZIP replacement — second short-cycle spare.',
    startingPrice: 0.15,
    marketCap: 9000,
    circulatingSupply: 4500,
    founder: 'Stage9 Authored',
    archetype: 'ZIP'
  }),
  Object.freeze({
    coinId: 103,
    name: 'OrbitCash',
    symbol: 'ORB',
    description: 'Authored MOON replacement — mid-tempo swing coin.',
    startingPrice: 1.40,
    marketCap: 16000,
    circulatingSupply: 5000,
    founder: 'Stage9 Authored',
    archetype: 'MOON'
  }),
  Object.freeze({
    coinId: 104,
    name: 'LumenVault',
    symbol: 'LMV',
    description: 'Authored MOON replacement — second mid-tempo spare.',
    startingPrice: 1.75,
    marketCap: 17500,
    circulatingSupply: 5200,
    founder: 'Stage9 Authored',
    archetype: 'MOON'
  }),
  Object.freeze({
    coinId: 105,
    name: 'Bullwark',
    symbol: 'BWK',
    description: 'Authored BULL replacement — slower larger swings.',
    startingPrice: 28.50,
    marketCap: 22000,
    circulatingSupply: 3000,
    founder: 'Stage9 Authored',
    archetype: 'BULL'
  }),
  Object.freeze({
    coinId: 106,
    name: 'RidgeChain',
    symbol: 'RGC',
    description: 'Authored BULL replacement — second larger-swing spare.',
    startingPrice: 31.20,
    marketCap: 24000,
    circulatingSupply: 2800,
    founder: 'Stage9 Authored',
    archetype: 'BULL'
  }),
  Object.freeze({
    coinId: 107,
    name: 'AnchorHodl',
    symbol: 'AHD',
    description: 'Authored HODL replacement — long-cycle heavyweight.',
    startingPrice: 55.00,
    marketCap: 30000,
    circulatingSupply: 2500,
    founder: 'Stage9 Authored',
    archetype: 'HODL'
  }),
  Object.freeze({
    coinId: 108,
    name: 'StoneReserve',
    symbol: 'SRV',
    description: 'Authored HODL replacement — second long-cycle spare.',
    startingPrice: 48.75,
    marketCap: 28000,
    circulatingSupply: 2600,
    founder: 'Stage9 Authored',
    archetype: 'HODL'
  }),
  Object.freeze({
    coinId: 109,
    name: 'ChaosSpark',
    symbol: 'CSK',
    description: 'Authored DEGEN replacement — irregular high-risk wildcard.',
    startingPrice: 0.25,
    marketCap: 7000,
    circulatingSupply: 6000,
    founder: 'Stage9 Authored',
    archetype: 'DEGEN'
  }),
  Object.freeze({
    coinId: 110,
    name: 'WildVolt',
    symbol: 'WVT',
    description: 'Authored DEGEN replacement — second irregular wildcard.',
    startingPrice: 0.40,
    marketCap: 8500,
    circulatingSupply: 5500,
    founder: 'Stage9 Authored',
    archetype: 'DEGEN'
  }),
  Object.freeze({
    coinId: 111,
    name: 'TrapDoor',
    symbol: 'TPD',
    description: 'Authored RUG replacement — widest irregular risk profile.',
    startingPrice: 0.18,
    marketCap: 6000,
    circulatingSupply: 7000,
    founder: 'Stage9 Authored',
    archetype: 'RUG'
  }),
  Object.freeze({
    coinId: 112,
    name: 'SinkHole',
    symbol: 'SNK',
    description: 'Authored RUG replacement — second irregular risk spare.',
    startingPrice: 0.22,
    marketCap: 6500,
    circulatingSupply: 6800,
    founder: 'Stage9 Authored',
    archetype: 'RUG'
  }),
  Object.freeze({
    coinId: 113,
    name: 'ZipStream',
    symbol: 'ZPS',
    description: 'Extra ZIP spare for sustained roster churn.',
    startingPrice: 0.11,
    marketCap: 7500,
    circulatingSupply: 4200,
    founder: 'Stage9 Authored',
    archetype: 'ZIP'
  }),
  Object.freeze({
    coinId: 114,
    name: 'MoonGlider',
    symbol: 'MGD',
    description: 'Extra MOON spare for sustained roster churn.',
    startingPrice: 2.10,
    marketCap: 18000,
    circulatingSupply: 4800,
    founder: 'Stage9 Authored',
    archetype: 'MOON'
  }),
  Object.freeze({
    coinId: 115,
    name: 'BullForge',
    symbol: 'BFR',
    description: 'Extra BULL spare for sustained roster churn.',
    startingPrice: 36.00,
    marketCap: 26000,
    circulatingSupply: 2700,
    founder: 'Stage9 Authored',
    archetype: 'BULL'
  }),
  Object.freeze({
    coinId: 116,
    name: 'DegenNova',
    symbol: 'DNV',
    description: 'Extra DEGEN spare for sustained roster churn.',
    startingPrice: 0.55,
    marketCap: 9000,
    circulatingSupply: 5800,
    founder: 'Stage9 Authored',
    archetype: 'DEGEN'
  }),
  // Recovery reserve: deliberately fresh identities, never recycled from
  // dead/live history. Keep these explicit and stable so operations can
  // audit the reserve consumption order.
  Object.freeze({ coinId: 117, name: 'AsterNode', symbol: 'AST', description: 'Recovery reserve ZIP replacement.', startingPrice: 0.19, marketCap: 9400, circulatingSupply: 5100, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 118, name: 'BeaconMint', symbol: 'BCM', description: 'Recovery reserve MOON replacement.', startingPrice: 1.95, marketCap: 19500, circulatingSupply: 4700, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 119, name: 'CinderBlock', symbol: 'CDB', description: 'Recovery reserve BULL replacement.', startingPrice: 34.80, marketCap: 25200, circulatingSupply: 2900, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 120, name: 'DriftVault', symbol: 'DFV', description: 'Recovery reserve HODL replacement.', startingPrice: 52.40, marketCap: 31200, circulatingSupply: 2400, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 121, name: 'EmberDash', symbol: 'EMD', description: 'Recovery reserve DEGEN replacement.', startingPrice: 0.36, marketCap: 8200, circulatingSupply: 6200, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 122, name: 'FaultLine', symbol: 'FLT', description: 'Recovery reserve RUG replacement.', startingPrice: 0.24, marketCap: 7200, circulatingSupply: 6900, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 123, name: 'GlimmerNet', symbol: 'GLN', description: 'Recovery reserve ZIP replacement.', startingPrice: 0.16, marketCap: 8800, circulatingSupply: 5300, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 124, name: 'HarborLoop', symbol: 'HLP', description: 'Recovery reserve MOON replacement.', startingPrice: 2.25, marketCap: 20800, circulatingSupply: 4600, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 125, name: 'IronRise', symbol: 'IRS', description: 'Recovery reserve BULL replacement.', startingPrice: 39.10, marketCap: 27400, circulatingSupply: 2750, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 126, name: 'JuniperHold', symbol: 'JHD', description: 'Recovery reserve HODL replacement.', startingPrice: 58.30, marketCap: 33400, circulatingSupply: 2250, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 127, name: 'KineticRift', symbol: 'KRF', description: 'Recovery reserve DEGEN replacement.', startingPrice: 0.62, marketCap: 9800, circulatingSupply: 5900, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 128, name: 'LavaBridge', symbol: 'LVB', description: 'Recovery reserve RUG replacement.', startingPrice: 0.29, marketCap: 7600, circulatingSupply: 6700, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 129, name: 'MosaicBit', symbol: 'MSB', description: 'Recovery reserve ZIP replacement.', startingPrice: 0.21, marketCap: 10200, circulatingSupply: 5000, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 130, name: 'NorthStar', symbol: 'NST', description: 'Recovery reserve MOON replacement.', startingPrice: 2.60, marketCap: 22400, circulatingSupply: 4400, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 131, name: 'OakFoundry', symbol: 'OKF', description: 'Recovery reserve BULL replacement.', startingPrice: 42.70, marketCap: 28900, circulatingSupply: 2600, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 132, name: 'PillarCoin', symbol: 'PIL', description: 'Recovery reserve HODL replacement.', startingPrice: 63.00, marketCap: 35600, circulatingSupply: 2150, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 133, name: 'QuasarRush', symbol: 'QSR', description: 'Recovery reserve DEGEN replacement.', startingPrice: 0.71, marketCap: 10500, circulatingSupply: 5700, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 134, name: 'RazorPool', symbol: 'RZP', description: 'Recovery reserve RUG replacement.', startingPrice: 0.33, marketCap: 7900, circulatingSupply: 6500, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 135, name: 'SolarThread', symbol: 'SLT', description: 'Recovery reserve ZIP replacement.', startingPrice: 0.27, marketCap: 11200, circulatingSupply: 4800, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 136, name: 'TideLedger', symbol: 'TDL', description: 'Recovery reserve MOON replacement.', startingPrice: 2.90, marketCap: 23800, circulatingSupply: 4300, founder: 'Recovery Reserve', archetype: 'MOON' }),
  // Third reserve. Coins live about 18 days, so a full market of ten uses one
  // every two days or so: sixty last roughly three months. Freqdom's announcer
  // (wnoise tools/coins.json) has to have a name recorded before it is added here.
  Object.freeze({ coinId: 137, name: 'UmberPeak', symbol: 'UMP', description: 'Third reserve BULL replacement.', startingPrice: 33.40, marketCap: 24600, circulatingSupply: 2850, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 138, name: 'VelvetAnchor', symbol: 'VAN', description: 'Third reserve HODL replacement.', startingPrice: 56.20, marketCap: 32400, circulatingSupply: 2300, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 139, name: 'WildOrchid', symbol: 'WOR', description: 'Third reserve DEGEN replacement.', startingPrice: 0.44, marketCap: 8700, circulatingSupply: 6000, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 140, name: 'XenonTrap', symbol: 'XTP', description: 'Third reserve RUG replacement.', startingPrice: 0.26, marketCap: 7300, circulatingSupply: 6800, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 141, name: 'YonderBit', symbol: 'YBT', description: 'Third reserve ZIP replacement.', startingPrice: 0.18, marketCap: 9000, circulatingSupply: 5200, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 142, name: 'ZenithOrb', symbol: 'ZNO', description: 'Third reserve MOON replacement.', startingPrice: 2.05, marketCap: 20100, circulatingSupply: 4650, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 143, name: 'GraniteRun', symbol: 'GNR', description: 'Third reserve BULL replacement.', startingPrice: 29.70, marketCap: 22800, circulatingSupply: 2950, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 144, name: 'WillowBank', symbol: 'WLB', description: 'Third reserve HODL replacement.', startingPrice: 50.30, marketCap: 29400, circulatingSupply: 2550, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 145, name: 'JackalJump', symbol: 'JKJ', description: 'Third reserve DEGEN replacement.', startingPrice: 0.31, marketCap: 7600, circulatingSupply: 6100, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 146, name: 'GhostPier', symbol: 'GHP', description: 'Third reserve RUG replacement.', startingPrice: 0.21, marketCap: 6400, circulatingSupply: 6900, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 147, name: 'DartSignal', symbol: 'DTS', description: 'Third reserve ZIP replacement.', startingPrice: 0.24, marketCap: 10800, circulatingSupply: 4900, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 148, name: 'LunarTide', symbol: 'LNT', description: 'Third reserve MOON replacement.', startingPrice: 1.60, marketCap: 17000, circulatingSupply: 5100, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 149, name: 'SummitForge', symbol: 'SMF', description: 'Third reserve BULL replacement.', startingPrice: 38.20, marketCap: 26900, circulatingSupply: 2700, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 150, name: 'CedarVault', symbol: 'CDV', description: 'Third reserve HODL replacement.', startingPrice: 60.80, marketCap: 34500, circulatingSupply: 2200, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 151, name: 'NeonPirate', symbol: 'NPR', description: 'Third reserve DEGEN replacement.', startingPrice: 0.58, marketCap: 9400, circulatingSupply: 5850, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 152, name: 'PaperBridge', symbol: 'PBR', description: 'Third reserve RUG replacement.', startingPrice: 0.31, marketCap: 7800, circulatingSupply: 6600, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 153, name: 'SwiftPenny', symbol: 'SWP', description: 'Third reserve ZIP replacement.', startingPrice: 0.13, marketCap: 8200, circulatingSupply: 4300, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 154, name: 'SilverOrbit', symbol: 'SVO', description: 'Third reserve MOON replacement.', startingPrice: 2.45, marketCap: 21600, circulatingSupply: 4500, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 155, name: 'TitanHarvest', symbol: 'THV', description: 'Third reserve BULL replacement.', startingPrice: 41.50, marketCap: 28300, circulatingSupply: 2620, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 156, name: 'EverStone', symbol: 'EVS', description: 'Third reserve HODL replacement.', startingPrice: 53.70, marketCap: 31700, circulatingSupply: 2380, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 157, name: 'ComicRocket', symbol: 'CMR', description: 'Third reserve DEGEN replacement.', startingPrice: 0.67, marketCap: 10100, circulatingSupply: 5750, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 158, name: 'MirageWell', symbol: 'MRW', description: 'Third reserve RUG replacement.', startingPrice: 0.28, marketCap: 7500, circulatingSupply: 6750, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 159, name: 'RapidRiver', symbol: 'RPR', description: 'Third reserve ZIP replacement.', startingPrice: 0.20, marketCap: 9900, circulatingSupply: 5050, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 160, name: 'CometTrail', symbol: 'CTL', description: 'Third reserve MOON replacement.', startingPrice: 2.75, marketCap: 23100, circulatingSupply: 4350, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 161, name: 'VulcanGate', symbol: 'VGT', description: 'Third reserve BULL replacement.', startingPrice: 35.90, marketCap: 25800, circulatingSupply: 2780, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 162, name: 'SlateHaven', symbol: 'SLH', description: 'Third reserve HODL replacement.', startingPrice: 49.60, marketCap: 28900, circulatingSupply: 2580, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 163, name: 'TurboFerret', symbol: 'TBF', description: 'Third reserve DEGEN replacement.', startingPrice: 0.39, marketCap: 8400, circulatingSupply: 6050, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 164, name: 'QuickSand', symbol: 'QSD', description: 'Third reserve RUG replacement.', startingPrice: 0.19, marketCap: 6100, circulatingSupply: 6980, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 165, name: 'BlinkToken', symbol: 'BKT', description: 'Third reserve ZIP replacement.', startingPrice: 0.17, marketCap: 8900, circulatingSupply: 5150, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 166, name: 'MoonLagoon', symbol: 'MLG', description: 'Third reserve MOON replacement.', startingPrice: 1.85, marketCap: 18900, circulatingSupply: 4750, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 167, name: 'CopperCrown', symbol: 'CPC', description: 'Third reserve BULL replacement.', startingPrice: 30.60, marketCap: 23300, circulatingSupply: 2920, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 168, name: 'SnowFortress', symbol: 'SFT', description: 'Third reserve HODL replacement.', startingPrice: 58.90, marketCap: 33700, circulatingSupply: 2240, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 169, name: 'DiceDragon', symbol: 'DDG', description: 'Third reserve DEGEN replacement.', startingPrice: 0.52, marketCap: 9100, circulatingSupply: 5900, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 170, name: 'BrokenCompass', symbol: 'BKC', description: 'Third reserve RUG replacement.', startingPrice: 0.32, marketCap: 7850, circulatingSupply: 6550, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 171, name: 'JetSparrow', symbol: 'JSP', description: 'Third reserve ZIP replacement.', startingPrice: 0.26, marketCap: 11000, circulatingSupply: 4850, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 172, name: 'StarLantern', symbol: 'STL', description: 'Third reserve MOON replacement.', startingPrice: 2.35, marketCap: 21200, circulatingSupply: 4550, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 173, name: 'RedwoodRise', symbol: 'RWR', description: 'Third reserve BULL replacement.', startingPrice: 37.10, marketCap: 26300, circulatingSupply: 2730, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 174, name: 'HearthGold', symbol: 'HGD', description: 'Third reserve HODL replacement.', startingPrice: 62.10, marketCap: 35100, circulatingSupply: 2170, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 175, name: 'PixelRiot', symbol: 'PXR', description: 'Third reserve DEGEN replacement.', startingPrice: 0.27, marketCap: 7200, circulatingSupply: 6200, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 176, name: 'FogBank', symbol: 'FGB', description: 'Third reserve RUG replacement.', startingPrice: 0.23, marketCap: 6700, circulatingSupply: 6850, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 177, name: 'LemonDash', symbol: 'LMD', description: 'Third reserve ZIP replacement.', startingPrice: 0.14, marketCap: 8500, circulatingSupply: 4400, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 178, name: 'NebulaMint', symbol: 'NBM', description: 'Third reserve MOON replacement.', startingPrice: 1.50, marketCap: 16500, circulatingSupply: 5150, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 179, name: 'AnvilMark', symbol: 'AVM', description: 'Third reserve BULL replacement.', startingPrice: 32.30, marketCap: 24100, circulatingSupply: 2880, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 180, name: 'LanternHold', symbol: 'LNH', description: 'Third reserve HODL replacement.', startingPrice: 51.80, marketCap: 30300, circulatingSupply: 2480, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 181, name: 'LaserLlama', symbol: 'LZL', description: 'Third reserve DEGEN replacement.', startingPrice: 0.64, marketCap: 9900, circulatingSupply: 5780, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 182, name: 'RustyAnchor', symbol: 'RYA', description: 'Third reserve RUG replacement.', startingPrice: 0.30, marketCap: 7700, circulatingSupply: 6650, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 183, name: 'HummingBird', symbol: 'HBD', description: 'Third reserve ZIP replacement.', startingPrice: 0.22, marketCap: 10400, circulatingSupply: 4950, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 184, name: 'EclipseRay', symbol: 'ECR', description: 'Third reserve MOON replacement.', startingPrice: 2.65, marketCap: 22700, circulatingSupply: 4380, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 185, name: 'BisonTrail', symbol: 'BST', description: 'Third reserve BULL replacement.', startingPrice: 40.20, marketCap: 27800, circulatingSupply: 2650, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 186, name: 'OldCastle', symbol: 'OCS', description: 'Third reserve HODL replacement.', startingPrice: 55.40, marketCap: 32100, circulatingSupply: 2330, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 187, name: 'MadHatter', symbol: 'MHT', description: 'Third reserve DEGEN replacement.', startingPrice: 0.48, marketCap: 8900, circulatingSupply: 5950, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 188, name: 'HollowOak', symbol: 'HOK', description: 'Third reserve RUG replacement.', startingPrice: 0.25, marketCap: 7100, circulatingSupply: 6820, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 189, name: 'FlashPebble', symbol: 'FPB', description: 'Third reserve ZIP replacement.', startingPrice: 0.19, marketCap: 9500, circulatingSupply: 5100, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 190, name: 'AuroraWing', symbol: 'ARW', description: 'Third reserve MOON replacement.', startingPrice: 2.15, marketCap: 20500, circulatingSupply: 4620, founder: 'Recovery Reserve', archetype: 'MOON' }),
  Object.freeze({ coinId: 191, name: 'CrestHammer', symbol: 'CHM', description: 'Third reserve BULL replacement.', startingPrice: 34.50, marketCap: 25100, circulatingSupply: 2820, founder: 'Recovery Reserve', archetype: 'BULL' }),
  Object.freeze({ coinId: 192, name: 'MarbleArch', symbol: 'MBA', description: 'Third reserve HODL replacement.', startingPrice: 57.60, marketCap: 33000, circulatingSupply: 2270, founder: 'Recovery Reserve', archetype: 'HODL' }),
  Object.freeze({ coinId: 193, name: 'CrazyComet', symbol: 'CZC', description: 'Third reserve DEGEN replacement.', startingPrice: 0.35, marketCap: 8000, circulatingSupply: 6080, founder: 'Recovery Reserve', archetype: 'DEGEN' }),
  Object.freeze({ coinId: 194, name: 'TrickMirror', symbol: 'TKM', description: 'Third reserve RUG replacement.', startingPrice: 0.27, marketCap: 7400, circulatingSupply: 6780, founder: 'Recovery Reserve', archetype: 'RUG' }),
  Object.freeze({ coinId: 195, name: 'RushLight', symbol: 'RSL', description: 'Third reserve ZIP replacement.', startingPrice: 0.25, marketCap: 10900, circulatingSupply: 4880, founder: 'Recovery Reserve', archetype: 'ZIP' }),
  Object.freeze({ coinId: 196, name: 'VegaSpring', symbol: 'VGS', description: 'Third reserve MOON replacement.', startingPrice: 1.75, marketCap: 17900, circulatingSupply: 4900, founder: 'Recovery Reserve', archetype: 'MOON' })
]);

const DEFAULT_REPLACEMENT_CONFIG = Object.freeze({
  // Delay between a permanent death and the eligibility of the next
  // authored replacement (S9-03 schedules against this single value).
  replacementDelayMs: 6 * HOUR_MS,
  // Target size of the live active market (~10 coins).
  targetActiveCount: 10,
  roster: AUTHORED_REPLACEMENT_ROSTER
});

// ---------------------------------------------------------------------------
// Validation — everything throws; nothing is coerced or defaulted.
// ---------------------------------------------------------------------------

class ReplacementConfigError extends Error {
  constructor(message) {
    super(`Invalid replacement configuration: ${message}`);
    this.name = 'ReplacementConfigError';
  }
}

class ReplacementIdentityError extends Error {
  constructor(message) {
    super(`Replacement identity error: ${message}`);
    this.name = 'ReplacementIdentityError';
  }
}

function failConfig(message) {
  throw new ReplacementConfigError(message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFiniteNumber(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failConfig(`${name} must be a finite number; received ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
  }
  return value;
}

function requirePositiveInteger(name, value) {
  requireFiniteNumber(name, value);
  if (!Number.isInteger(value) || value <= 0) {
    failConfig(`${name} must be a positive integer; received ${value}`);
  }
  return value;
}

function requireNonEmptyString(name, value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    failConfig(`${name} must be a non-empty string; received ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
  }
  return value;
}

// Mandatory explicit archetype. Missing OR invalid fails LOUDLY.
// There is NO silent MOON (or any other) fallback — contrast marketDomain
// resolveArchetypeId, which must never be used for replacements.
function requireExplicitArchetype(name, archetype) {
  if (archetype === undefined || archetype === null) {
    failConfig(`${name}: archetype is mandatory and must be set explicitly (no silent default; MOON is never substituted)`);
  }
  if (typeof archetype !== 'string') {
    failConfig(`${name}: archetype must be a string; received ${typeof archetype}`);
  }
  if (!VALID_ARCHETYPE_IDS.includes(archetype)) {
    failConfig(`${name}: archetype ${JSON.stringify(archetype)} is not a valid archetype (expected one of ${VALID_ARCHETYPE_IDS.join(', ')}); no silent fallback applies`);
  }
  return archetype;
}

function getHistoricalReservedCoinIds() {
  return HISTORICAL_RESERVED_COIN_IDS.slice();
}

// Canonical permanent reserved IDs UNION caller-supplied additional IDs.
// additionalHistoricalIds never replaces the baseline; omit/null/undefined
// means the permanent set alone. Array and Set both work.
function resolveReservedCoinIds(additionalHistoricalIds) {
  const reserved = new Set(HISTORICAL_RESERVED_COIN_IDS);
  if (additionalHistoricalIds == null) {
    return reserved;
  }
  const extras = additionalHistoricalIds instanceof Set
    ? additionalHistoricalIds
    : Array.from(additionalHistoricalIds);
  for (const raw of extras) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) {
      reserved.add(n);
    }
  }
  return reserved;
}

// Fail loudly when a coin_id collides with the permanent baseline OR any
// additional historical/runtime identities the caller supplied.
function assertIdentityUnused(coinId, additionalHistoricalIds) {
  const id = Number(coinId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ReplacementIdentityError(`coinId must be a positive integer; received ${String(coinId)}`);
  }
  const reserved = resolveReservedCoinIds(additionalHistoricalIds);
  if (reserved.has(id)) {
    throw new ReplacementIdentityError(
      `coin_id ${id} collides with a historical or live identity; dead and live coin_ids are never reused`
    );
  }
  return id;
}

// Validate one authored replacement definition. Returns a frozen copy.
function validateReplacementDefinition(definition, {
  historicalIds,
  path = 'replacement'
} = {}) {
  if (!isPlainObject(definition)) {
    failConfig(`${path} must be an object; received ${Array.isArray(definition) ? 'array' : typeof definition}`);
  }

  const requiredKeys = [
    'coinId', 'name', 'symbol', 'description', 'startingPrice',
    'marketCap', 'circulatingSupply', 'founder', 'archetype'
  ];
  for (const key of requiredKeys) {
    if (!(key in definition)) {
      // Archetype absence is called out with the mandatory-archetype wording
      // so tests can pin "no silent MOON fallback" explicitly.
      if (key === 'archetype') {
        requireExplicitArchetype(`${path}.archetype`, definition.archetype);
      }
      failConfig(`${path} is missing required field ${key}`);
    }
  }

  const coinId = requirePositiveInteger(`${path}.coinId`, definition.coinId);
  assertIdentityUnused(coinId, historicalIds);

  requireNonEmptyString(`${path}.name`, definition.name);
  requireNonEmptyString(`${path}.symbol`, definition.symbol);
  if (definition.symbol.length > 10) {
    failConfig(`${path}.symbol exceeds the coins.symbol VARCHAR(10) limit`);
  }
  requireNonEmptyString(`${path}.description`, definition.description);
  requireNonEmptyString(`${path}.founder`, definition.founder);

  requireFiniteNumber(`${path}.startingPrice`, definition.startingPrice);
  if (!(definition.startingPrice > 0)) {
    failConfig(`${path}.startingPrice must be strictly positive; received ${definition.startingPrice}`);
  }
  requireFiniteNumber(`${path}.marketCap`, definition.marketCap);
  if (!(definition.marketCap > 0)) {
    failConfig(`${path}.marketCap must be strictly positive; received ${definition.marketCap}`);
  }
  requirePositiveInteger(`${path}.circulatingSupply`, definition.circulatingSupply);

  const archetype = requireExplicitArchetype(`${path}.archetype`, definition.archetype);

  return Object.freeze({
    coinId,
    name: definition.name.trim(),
    symbol: definition.symbol.trim().toUpperCase(),
    description: definition.description.trim(),
    startingPrice: definition.startingPrice,
    marketCap: definition.marketCap,
    circulatingSupply: definition.circulatingSupply,
    founder: definition.founder.trim(),
    archetype
  });
}

function validateReplacementConfig(config, { historicalIds } = {}) {
  if (!isPlainObject(config)) {
    failConfig(`config must be an object; received ${Array.isArray(config) ? 'array' : typeof config}`);
  }
  requirePositiveInteger('replacementDelayMs', config.replacementDelayMs);
  requirePositiveInteger('targetActiveCount', config.targetActiveCount);
  if (!Array.isArray(config.roster)) {
    failConfig(`roster must be an array; received ${typeof config.roster}`);
  }
  if (config.roster.length < config.targetActiveCount) {
    failConfig(
      `roster length ${config.roster.length} is below targetActiveCount ${config.targetActiveCount}; the pool must be large enough to refill the active market without recycling identities`
    );
  }

  const seenIds = new Set();
  const seenSymbols = new Set();
  const validated = [];
  for (let i = 0; i < config.roster.length; i++) {
    const entry = validateReplacementDefinition(config.roster[i], {
      historicalIds,
      path: `roster[${i}]`
    });
    if (seenIds.has(entry.coinId)) {
      failConfig(`roster has duplicate coinId ${entry.coinId}`);
    }
    if (seenSymbols.has(entry.symbol)) {
      failConfig(`roster has duplicate symbol ${entry.symbol}`);
    }
    seenIds.add(entry.coinId);
    seenSymbols.add(entry.symbol);
    validated.push(entry);
  }

  return Object.freeze({
    replacementDelayMs: config.replacementDelayMs,
    targetActiveCount: config.targetActiveCount,
    roster: Object.freeze(validated.slice())
  });
}

function deepFreezeRoster(config) {
  return validateReplacementConfig(config);
}

// Resolve effective config. Defaults validate at load; overrides re-validate.
function resolveReplacementConfig(overrides) {
  if (overrides === undefined || overrides === null) {
    return DEFAULT_REPLACEMENT_CONFIG;
  }
  if (!isPlainObject(overrides)) {
    failConfig(`overrides must be an object; received ${Array.isArray(overrides) ? 'array' : typeof overrides}`);
  }
  const merged = {
    replacementDelayMs: overrides.replacementDelayMs !== undefined
      ? overrides.replacementDelayMs
      : DEFAULT_REPLACEMENT_CONFIG.replacementDelayMs,
    targetActiveCount: overrides.targetActiveCount !== undefined
      ? overrides.targetActiveCount
      : DEFAULT_REPLACEMENT_CONFIG.targetActiveCount,
    roster: overrides.roster !== undefined
      ? overrides.roster
      : DEFAULT_REPLACEMENT_CONFIG.roster
  };
  return validateReplacementConfig(merged);
}

function getReplacementDelayMs(config = resolveReplacementConfig()) {
  const resolved = config === DEFAULT_REPLACEMENT_CONFIG
    ? config
    : resolveReplacementConfig(config);
  return resolved.replacementDelayMs;
}

function getTargetActiveCount(config = resolveReplacementConfig()) {
  const resolved = config === DEFAULT_REPLACEMENT_CONFIG
    ? config
    : resolveReplacementConfig(config);
  return resolved.targetActiveCount;
}

// Load the authored roster. Deterministic: same order and ids every call.
function loadReplacementRoster(config = resolveReplacementConfig()) {
  const resolved = config === DEFAULT_REPLACEMENT_CONFIG
    ? config
    : (Array.isArray(config) ? validateReplacementConfig({
      replacementDelayMs: DEFAULT_REPLACEMENT_CONFIG.replacementDelayMs,
      targetActiveCount: DEFAULT_REPLACEMENT_CONFIG.targetActiveCount,
      roster: config
    }) : resolveReplacementConfig(config));
  // Return a fresh shallow array of the frozen entries (order preserved).
  return resolved.roster.slice();
}

// Next unused authored definition in stable roster order.
// usedAuthoredIds: Set/Array of coinIds already consumed (inserted or reserved).
// Returns the definition or null when the pool is exhausted.
function peekNextReplacement(usedAuthoredIds = [], config = resolveReplacementConfig()) {
  const used = usedAuthoredIds instanceof Set
    ? usedAuthoredIds
    : new Set(Array.from(usedAuthoredIds, Number));
  const roster = loadReplacementRoster(config);
  for (const definition of roster) {
    if (!used.has(definition.coinId)) {
      return definition;
    }
  }
  return null;
}

// Live roster coin_ids (from marketDomain) — documented for S9-03 consumers.
function getLiveGameplayCoinIds() {
  return Array.from(GAMEPLAY_ROSTER.keys()).sort((a, b) => a - b);
}

// Defaults validated at module load — a broken authored roster fails the
// process before any consumer can pick a malformed replacement.
validateReplacementConfig(DEFAULT_REPLACEMENT_CONFIG);
Object.freeze(DEFAULT_REPLACEMENT_CONFIG);

module.exports = {
  VALID_ARCHETYPE_IDS,
  HISTORICAL_RESERVED_COIN_IDS,
  AUTHORED_REPLACEMENT_ROSTER,
  DEFAULT_REPLACEMENT_CONFIG,
  ReplacementConfigError,
  ReplacementIdentityError,
  LEGACY_RETIRED_COIN_IDS,
  getHistoricalReservedCoinIds,
  getLiveGameplayCoinIds,
  resolveReservedCoinIds,
  assertIdentityUnused,
  validateReplacementDefinition,
  validateReplacementConfig,
  resolveReplacementConfig,
  getReplacementDelayMs,
  getTargetActiveCount,
  loadReplacementRoster,
  peekNextReplacement
};
