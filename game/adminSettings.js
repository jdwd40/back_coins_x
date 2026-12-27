// Operator-controlled market settings (admin panel, migration 034).
//
// One validated JSON document. With no stored row every accessor below is an
// identity: the engine runs its built-in defaults on the real clock.
//
// The MARKET CLOCK is how price speed works. Prices are a pure function of
// authoritative time, so speeding the market up means running the pricing
// engine on a clock that advances `speed` market-ms per real ms. Only pricing,
// condition and macro-climate maths use market time. Events, Director
// decisions, history stamps and deaths stay on the real clock. Every speed or
// pause change re-anchors the clock, so market time is continuous and never
// runs backwards (a backwards clock would make checkpoints "from the future"
// and abort the writer).

const { MARKET_PHASE_IDS, DIRECTOR_CONTROL_MODE_IDS, resolveSimulationConfig } = require('./simulationConfig');
const { scaleEnvironment } = require('./marketDirector');

const LIMITS = Object.freeze({
  tickIntervalMs: Object.freeze({ min: 10 * 1000, max: 10 * 60 * 1000 }),
  speed: Object.freeze({ min: 0.1, max: 20 }),
  maxEventsPerCoin: Object.freeze({ min: 0, max: 12 }),
  baseEventsPerSide: Object.freeze({ min: 1, max: 6 }),
  price: Object.freeze({ min: 0.0001, max: 1000000 })
});
const ROLE_IDS = Object.freeze(['GOLDEN', 'DEMON']);
// Market time to remember ended climates and clock speeds for. Longer than any
// price cycle, crash episode or return window that can still refer to them.
const MARKET_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;
// Longest engine look-behind over price history (the condition return window).
const REBASE_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_SETTINGS = Object.freeze({
  tickIntervalMs: null, // null = the writer's built-in 30s cadence
  speed: 1,
  paused: false,
  deathsEnabled: true,
  clock: null, // { realMs, marketMs } anchor; null = real time
  clockHistory: Object.freeze([]), // earlier { realMs, marketMs, rate } segments, oldest first
  maxEventsPerCoin: null, // null = built-in caps
  eventCapHighWater: null, // largest cap ever applied (schema verifier)
  baseEventsPerSide: 1,
  directorOverride: null, // { mode, intensity, untilMs|null, setAtMs }
  regimeSpans: Object.freeze([]), // { regime, intensity, fromMs, toMs|null } in MARKET time
  autoRoles: true,
  roles: Object.freeze([]), // { coinId, role, untilMs|null }
  rebasedAt: Object.freeze({}) // coinId -> real ms of its last admin price change
});

class AdminInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AdminInputError';
    this.status = status;
  }
}

function fail(message) {
  throw new AdminInputError(message);
}

function requireNumber(name, value, { min, max }, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(`${name} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}.`);
  }
}

function requireInstant(name, value, nullable) {
  if (nullable && value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${name} must be a timestamp in milliseconds.`);
}

function requireBoolean(name, value) {
  if (typeof value !== 'boolean') fail(`${name} must be true or false.`);
}

// Merge a stored/partial document over the defaults and validate everything.
function normalizeSettings(raw) {
  if (raw === null || raw === undefined) return DEFAULT_SETTINGS;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('Settings must be an object.');
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_SETTINGS)) fail(`Unknown setting ${key}.`);
  }
  const s = { ...DEFAULT_SETTINGS, ...raw };
  if (s.tickIntervalMs !== null) requireNumber('tickIntervalMs', s.tickIntervalMs, LIMITS.tickIntervalMs, true);
  requireNumber('speed', s.speed, LIMITS.speed);
  for (const key of ['paused', 'deathsEnabled', 'autoRoles']) requireBoolean(key, s[key]);
  if (s.clock !== null) {
    if (typeof s.clock !== 'object') fail('clock must be an anchor or null.');
    requireInstant('clock.realMs', s.clock.realMs);
    requireInstant('clock.marketMs', s.clock.marketMs);
  }
  if (!Array.isArray(s.clockHistory)) fail('clockHistory must be a list.');
  for (const segment of s.clockHistory) {
    for (const key of ['realMs', 'marketMs', 'rate']) requireInstant(`clockHistory.${key}`, segment[key]);
  }
  if (s.maxEventsPerCoin !== null) requireNumber('maxEventsPerCoin', s.maxEventsPerCoin, LIMITS.maxEventsPerCoin, true);
  if (s.eventCapHighWater !== null) requireNumber('eventCapHighWater', s.eventCapHighWater, LIMITS.maxEventsPerCoin, true);
  requireNumber('baseEventsPerSide', s.baseEventsPerSide, LIMITS.baseEventsPerSide, true);
  if (s.directorOverride !== null) {
    const o = s.directorOverride;
    if (!DIRECTOR_CONTROL_MODE_IDS.includes(o.mode)) fail(`Director mode must be one of ${DIRECTOR_CONTROL_MODE_IDS.join(', ')}.`);
    requireNumber('Director intensity', o.intensity, { min: 0, max: 1 });
    requireInstant('directorOverride.untilMs', o.untilMs, true);
    requireInstant('directorOverride.setAtMs', o.setAtMs);
  }
  if (!Array.isArray(s.regimeSpans)) fail('regimeSpans must be a list.');
  for (const span of s.regimeSpans) {
    if (!MARKET_PHASE_IDS.includes(span.regime)) fail(`Climate must be one of ${MARKET_PHASE_IDS.join(', ')}.`);
    requireNumber('Climate intensity', span.intensity, { min: 0, max: 1 });
    requireInstant('regimeSpans.fromMs', span.fromMs);
    requireInstant('regimeSpans.toMs', span.toMs, true);
  }
  if (!Array.isArray(s.roles)) fail('roles must be a list.');
  const seen = new Set();
  for (const entry of s.roles) {
    if (!entry || !Number.isInteger(entry.coinId) || entry.coinId <= 0) fail('Each role needs a valid coin.');
    if (!ROLE_IDS.includes(entry.role)) fail('A role must be GOLDEN or DEMON.');
    requireInstant('roles.untilMs', entry.untilMs, true);
    if (seen.has(entry.coinId)) fail(`Coin ${entry.coinId} can only have one role.`);
    seen.add(entry.coinId);
  }
  if (typeof s.rebasedAt !== 'object' || s.rebasedAt === null || Array.isArray(s.rebasedAt)) fail('rebasedAt must be an object.');
  for (const value of Object.values(s.rebasedAt)) requireInstant('rebasedAt', value);
  return s;
}

async function loadAdminSettings(queryable, { forUpdate = false } = {}) {
  const { rows } = await queryable.query(
    `SELECT settings FROM admin_settings WHERE id = 1${forUpdate ? ' FOR UPDATE' : ''}`
  );
  return normalizeSettings(rows.length === 0 ? null : rows[0].settings);
}

async function saveAdminSettings(client, settings) {
  const valid = normalizeSettings(settings);
  await client.query(
    `INSERT INTO admin_settings (id, settings) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [JSON.stringify(valid)]
  );
  return valid;
}

// --- market clock -----------------------------------------------------------

function marketNowMs(settings, realNowMs) {
  if (settings.clock === null) return realNowMs;
  const rate = settings.paused ? 0 : settings.speed;
  const elapsed = Math.max(0, realNowMs - settings.clock.realMs);
  return Math.round(settings.clock.marketMs + elapsed * rate);
}

// Apply a speed/pause change by anchoring the clock at the current instant.
function withClockChange(settings, { speed = settings.speed, paused = settings.paused }, realNowMs) {
  if (speed === settings.speed && paused === settings.paused) return settings;
  const marketMs = marketNowMs(settings, realNowMs);
  const segments = settings.clock === null ? [] : [
    ...settings.clockHistory,
    { ...settings.clock, rate: settings.paused ? 0 : settings.speed }
  ];
  return {
    ...settings,
    speed,
    paused,
    clock: { realMs: realNowMs, marketMs },
    // A segment ends where the next begins; drop those ended long ago.
    clockHistory: segments.filter((_, i) => (i + 1 < segments.length ? segments[i + 1].marketMs : marketMs) > marketMs - MARKET_MEMORY_MS)
  };
}

// Inverse of the market clock: the latest real instant at which market time
// was at or before marketMs, across every speed change and pause.
function realMsAt(settings, marketMs) {
  if (settings.clock === null) return marketMs;
  const segments = [...settings.clockHistory, { ...settings.clock, rate: settings.paused ? 0 : settings.speed }];
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const { realMs, marketMs: startMs, rate } = segments[i];
    if (marketMs >= startMs) return rate === 0 ? realMs : realMs + (marketMs - startMs) / rate;
  }
  // Before the first change the two clocks ran together.
  return segments[0].realMs - (segments[0].marketMs - marketMs);
}

// --- engine config ----------------------------------------------------------

// The per-direction cap leaves room for the opposite side.
function perSideCap(maxEventsPerCoin) {
  return Math.max(1, maxEventsPerCoin - 1);
}

function engineConfig(settings) {
  if (settings.maxEventsPerCoin === null || settings.maxEventsPerCoin === 0) return resolveSimulationConfig();
  const side = perSideCap(settings.maxEventsPerCoin);
  return resolveSimulationConfig({
    persistentEvents: {
      maxActivePerCoin: settings.maxEventsPerCoin,
      maxActivePositivePerCoin: side,
      maxActiveNegativePerCoin: side
    },
    directorControl: { maxTargetPositivePerCoin: side, maxTargetNegativePerCoin: side }
  });
}

// --- Director, climate and roles --------------------------------------------

function activeDirectorOverride(settings, realNowMs) {
  const o = settings.directorOverride;
  return o !== null && (o.untilMs === null || o.untilMs > realNowMs) ? o : null;
}

function regimeSpanAt(settings, marketMs) {
  for (let i = settings.regimeSpans.length - 1; i >= 0; i -= 1) {
    const span = settings.regimeSpans[i];
    if (marketMs >= span.fromMs && (span.toMs === null || marketMs < span.toMs)) return span;
  }
  return null;
}

// End the running climate span and optionally open a new one. Ended spans are
// kept: a price cycle looks its climate up by its START instant, so dropping
// a span would re-price cycles already in flight and make prices jump.
function withRegime(settings, next, marketMs) {
  const spans = settings.regimeSpans
    .map((span) => (span.toMs === null ? { ...span, toMs: marketMs } : span))
    .filter((span) => span.toMs > span.fromMs && span.toMs > marketMs - MARKET_MEMORY_MS);
  if (next !== null) spans.push({ regime: next.regime, intensity: next.intensity, fromMs: marketMs, toMs: null });
  return { ...settings, regimeSpans: spans };
}

// Overlay forced climates on the deterministic Market Director. regimeAt stays
// the deterministic chain: it is the committed, bit-verified resume cursor.
function wrapDirectorProvider(provider, settings, config) {
  if (settings.regimeSpans.length === 0) return provider;
  return {
    ...provider,
    environmentAt(marketMs) {
      const span = regimeSpanAt(settings, marketMs);
      return span === null
        ? provider.environmentAt(marketMs)
        : scaleEnvironment(config.director.regimes[span.regime].environment, span.intensity);
    }
  };
}

// Every coin currently golden/demon: admin assignments first, then the
// Director's own pick where it does not contradict one of them.
function effectiveRoles(settings, decision, realNowMs) {
  const golden = new Set();
  const demon = new Set();
  for (const entry of settings.roles) {
    if (entry.untilMs !== null && entry.untilMs <= realNowMs) continue;
    (entry.role === 'GOLDEN' ? golden : demon).add(entry.coinId);
  }
  if (settings.autoRoles && decision) {
    const held = (coinId, expiresAt) => (
      coinId !== null && coinId !== undefined && new Date(expiresAt).getTime() > realNowMs ? coinId : null
    );
    const g = held(decision.goldenCoinId, decision.goldenExpiresAt);
    const d = held(decision.demonCoinId, decision.demonExpiresAt);
    if (g !== null && !demon.has(Number(g))) golden.add(Number(g));
    if (d !== null && !golden.has(Number(d))) demon.add(Number(d));
  }
  return { golden, demon };
}

function hasRoleControl(settings, realNowMs) {
  return !settings.autoRoles || settings.roles.some((r) => r.untilMs === null || r.untilMs > realNowMs);
}

// The earliest price-history instant the engine may compare a coin against:
// an admin price change is not a market move, so nothing looks across it.
function historyFloorMs(settings, coinId) {
  return settings.rebasedAt[coinId] ?? null;
}

module.exports = {
  LIMITS,
  ROLE_IDS,
  REBASE_MEMORY_MS,
  DEFAULT_SETTINGS,
  AdminInputError,
  requireNumber,
  normalizeSettings,
  loadAdminSettings,
  saveAdminSettings,
  marketNowMs,
  realMsAt,
  withClockChange,
  perSideCap,
  engineConfig,
  activeDirectorOverride,
  regimeSpanAt,
  withRegime,
  wrapDirectorProvider,
  effectiveRoles,
  hasRoleControl,
  historyFloorMs
};
