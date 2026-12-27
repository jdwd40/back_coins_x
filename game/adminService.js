// Admin panel actions. Every market mutation runs in one transaction that
// takes the coin row locks first — the same order as the market writer — so an
// action lands between two batches, never inside one.

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../db/connection');
const persistentWorld = require('./persistentWorld');
const { PERSISTENT_ACTIVATION_CONTEXT } = require('./persistentPricing');
const { roundGamePrice } = require('./marketDomain');
const { PERSISTENT_STARTING_CASH } = require('./persistentEconomy');
const { applyLocalTimeouts, isDatabaseTimeoutError } = require('../db/timeouts');
const { MARKET_PHASE_IDS, DIRECTOR_CONTROL_MODE_IDS } = require('./simulationConfig');
const coinStateModel = require('../models/marketCoinState.model');
const checkpointModel = require('../models/pricingCheckpoint.model');
const adminSettings = require('./adminSettings');

const { AdminInputError, LIMITS, requireNumber } = adminSettings;
const TX_LIMITS = { statementTimeoutMs: 120000, lockTimeoutMs: 15000 };
const MAX_CASH = 1000000000;

async function audit(client, action, details = {}) {
  await client.query('INSERT INTO admin_audit_log (action, details) VALUES ($1, $2)', [action, JSON.stringify(details)]);
}

async function transaction(work) {
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    await applyLocalTimeouts(client, TX_LIMITS);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (isDatabaseTimeoutError(err)) {
      throw new AdminInputError('The market was busy, so nothing was changed. Try again.', 503);
    }
    throw err;
  } finally {
    client.release();
  }
}

// work({ client, world, settings, coins, nowMs, marketNowMs }) may return
// { settings } to persist a new settings document.
function marketTransaction(work) {
  return transaction(async (client) => {
    const { rows: coins } = await client.query(
      'SELECT coin_id, symbol, current_price, cycle_baseline_price, retired FROM coins ORDER BY coin_id FOR UPDATE'
    );
    const world = await persistentWorld.resolveActiveWorld(client);
    const settings = await adminSettings.loadAdminSettings(client, { forUpdate: true });
    // Read after the locks: a batch we queued behind has an earlier instant.
    const nowMs = Date.now();
    const marketNowMs = adminSettings.marketNowMs(settings, nowMs);
    const result = await work({ client, world, settings, coins, nowMs, marketNowMs });
    if (result && result.settings) await adminSettings.saveAdminSettings(client, result.settings);
    return result ? result.value : undefined;
  });
}

// --- settings and Director --------------------------------------------------

const TUNABLE = ['tickIntervalMs', 'speed', 'paused', 'deathsEnabled', 'maxEventsPerCoin', 'baseEventsPerSide', 'autoRoles'];

function updateSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new AdminInputError('Send the settings to change.');
  for (const key of Object.keys(patch)) {
    if (!TUNABLE.includes(key)) throw new AdminInputError(`Unknown setting ${key}.`);
  }
  return marketTransaction(async ({ client, settings, nowMs }) => {
    const { speed = settings.speed, paused = settings.paused, ...rest } = patch;
    // Validate before the clock maths uses the numbers.
    adminSettings.normalizeSettings({ ...settings, ...rest, speed, paused });
    const next = { ...adminSettings.withClockChange(settings, { speed, paused }, nowMs), ...rest };
    if (next.maxEventsPerCoin !== null) {
      next.eventCapHighWater = Math.max(next.eventCapHighWater ?? 0, next.maxEventsPerCoin);
    }
    await audit(client, 'settings.update', patch);
    return { settings: next, value: next };
  });
}

function untilFromMinutes(minutes, nowMs) {
  if (minutes === null || minutes === undefined) return null;
  requireNumber('Minutes', minutes, { min: 1, max: 7 * 24 * 60 });
  return nowMs + minutes * 60 * 1000;
}

function setDirectorMode({ mode = null, intensity = 0.7, minutes = null } = {}) {
  return marketTransaction(async ({ client, settings, nowMs }) => {
    let directorOverride = null;
    if (mode !== null) {
      if (!DIRECTOR_CONTROL_MODE_IDS.includes(mode)) throw new AdminInputError(`Director mode must be one of ${DIRECTOR_CONTROL_MODE_IDS.join(', ')}.`);
      requireNumber('Intensity', intensity, { min: 0, max: 1 });
      directorOverride = { mode, intensity, untilMs: untilFromMinutes(minutes, nowMs), setAtMs: nowMs };
    }
    await audit(client, 'director.mode', { mode, intensity, minutes });
    return { settings: { ...settings, directorOverride } };
  });
}

function setClimate({ regime = null, intensity = 0.7 } = {}) {
  return marketTransaction(async ({ client, settings, marketNowMs }) => {
    if (regime !== null) {
      if (!MARKET_PHASE_IDS.includes(regime)) throw new AdminInputError(`Climate must be one of ${MARKET_PHASE_IDS.join(', ')}.`);
      requireNumber('Intensity', intensity, { min: 0, max: 1 });
    }
    await audit(client, 'director.climate', { regime, intensity });
    return { settings: adminSettings.withRegime(settings, regime === null ? null : { regime, intensity }, marketNowMs) };
  });
}

function setRoles({ roles } = {}) {
  if (!Array.isArray(roles)) throw new AdminInputError('Send a list of roles.');
  return marketTransaction(async ({ client, world, settings, coins, nowMs }) => {
    const live = new Set((await liveCoins(client, world, coins)).map((c) => c.coinId));
    const next = roles.map((entry) => {
      const { coinId, role, minutes = null } = entry || {};
      if (!live.has(coinId)) throw new AdminInputError(`Coin ${coinId} is not a live coin.`);
      return { coinId, role, untilMs: untilFromMinutes(minutes, nowMs) };
    });
    await audit(client, 'coins.roles', { roles });
    return { settings: { ...settings, roles: next } };
  });
}

// --- coins ------------------------------------------------------------------

async function liveCoins(client, world, coins) {
  const states = await coinStateModel.loadCoinStates(client, world.worldId);
  return coins
    .filter((coin) => !coin.retired && states.get(coin.coin_id)?.status === 'ALIVE')
    .map((coin) => ({
      coinId: coin.coin_id,
      symbol: coin.symbol,
      basePrice: parseFloat(coin.cycle_baseline_price),
      state: states.get(coin.coin_id)
    }));
}

function requirePrice(name, value) {
  requireNumber(name, value, LIMITS.price);
  return roundGamePrice(value);
}

// Move live coins to new prices. The price is recomputed from its checkpoint
// every batch, so changing coins.current_price alone would last one tick: the
// whole pricing anchor (cycle, crash damage, reference, peak, condition) moves.
async function repriceCoins({ client, world, settings, nowMs, marketNowMs }, targets) {
  const checkpoints = await checkpointModel.loadCheckpoints(client, world.seed);
  const instant = new Date(nowMs).toISOString();
  const rebasedAt = Object.fromEntries(
    Object.entries(settings.rebasedAt).filter(([, ms]) => nowMs - ms < adminSettings.REBASE_MEMORY_MS)
  );
  for (const { coin, price } of targets) {
    const stored = checkpoints.get(coin.coinId);
    await checkpointModel.upsertCheckpoint(client, {
      coinId: coin.coinId,
      seed: world.seed,
      checkpointMs: marketNowMs,
      domainCycleIndex: stored ? stored.domainCycleIndex + 1 : 0,
      domainCycleStartMs: marketNowMs,
      domainAnchor: price,
      domainBoundary: price,
      crashEpisodeIndex: stored ? stored.crashEpisodeIndex + 1 : 1,
      crashCursorMs: marketNowMs,
      crashFactor: 1,
      activationContext: PERSISTENT_ACTIVATION_CONTEXT
    });
    await coinStateModel.upsertCoinState(client, {
      ...coin.state, condition: 0, structuralReference: price, peakReference: price
    });
    await client.query('UPDATE coins SET current_price = $1 WHERE coin_id = $2', [price, coin.coinId]);
    await client.query(
      `INSERT INTO price_history (coin_id, cycle_id, price, created_at, source) VALUES ($1, NULL, $2, $3, 'MARKET_TICK')`,
      [coin.coinId, price, instant]
    );
    rebasedAt[coin.coinId] = nowMs;
  }
  return { ...settings, rebasedAt };
}

async function setBasePrice(client, coinId, price) {
  await client.query('UPDATE coins SET cycle_baseline_price = $1 WHERE coin_id = $2', [price, coinId]);
}

function updateCoin(coinId, { price, basePrice } = {}) {
  if (price === undefined && basePrice === undefined) throw new AdminInputError('Enter a price or a base price.');
  return marketTransaction(async (ctx) => {
    const coin = (await liveCoins(ctx.client, ctx.world, ctx.coins)).find((c) => c.coinId === coinId);
    if (!coin) throw new AdminInputError('That coin is not live.', 404);
    if (basePrice !== undefined) await setBasePrice(ctx.client, coinId, requirePrice('Base price', basePrice));
    await audit(ctx.client, 'coin.update', { coinId, symbol: coin.symbol, price, basePrice });
    if (price === undefined) return null;
    return { settings: await repriceCoins(ctx, [{ coin, price: requirePrice('Price', price) }]) };
  });
}

function randomRange({ min, max } = {}) {
  requirePrice('Lowest price', min);
  requirePrice('Highest price', max);
  if (max < min) throw new AdminInputError('The highest price must not be below the lowest.');
  return { min, max };
}

// Log-uniform: £0.10-£100 gives as many coins under £3 as over it.
function randomPrice({ min, max }) {
  const u = crypto.randomInt(0, 2 ** 32) / 2 ** 32;
  return roundGamePrice(Math.min(max, Math.max(min, Math.exp(Math.log(min) + (Math.log(max) - Math.log(min)) * u))));
}

async function repriceAll(ctx, { mode, min, max, setAsBase = false }) {
  if (mode !== 'base' && mode !== 'random') throw new AdminInputError('Prices must be reset to base or random.');
  const range = mode === 'random' ? randomRange({ min, max }) : null;
  const targets = (await liveCoins(ctx.client, ctx.world, ctx.coins)).map((coin) => ({
    coin, price: range ? randomPrice(range) : roundGamePrice(coin.basePrice)
  }));
  if (range && setAsBase) {
    for (const { coin, price } of targets) await setBasePrice(ctx.client, coin.coinId, price);
  }
  const settings = await repriceCoins(ctx, targets);
  return { settings, prices: targets.map(({ coin, price }) => ({ coinId: coin.coinId, symbol: coin.symbol, price })) };
}

function resetPrices(options = {}) {
  return marketTransaction(async (ctx) => {
    const { settings, prices } = await repriceAll(ctx, options);
    await audit(ctx.client, 'coins.reprice', { ...options, prices });
    return { settings, value: { prices } };
  });
}

// --- history and market reset -----------------------------------------------

async function clearHistory(client, { price = false, market = false }) {
  if (price) {
    await client.query('TRUNCATE price_history');
    const { rows } = await client.query("SELECT to_regclass('public.price_history_rollups') AS reg");
    if (rows[0].reg) await client.query('TRUNCATE price_history_rollups');
  }
  if (market) await client.query('TRUNCATE market_history');
}

function clearHistories({ price = false, market = false } = {}) {
  if (price !== true && market !== true) throw new AdminInputError('Choose which history to clear.');
  return marketTransaction(async ({ client, world, coins, nowMs }) => {
    await clearHistory(client, { price, market });
    if (price) {
      // One opening point per live coin so charts and 1-minute moves restart.
      for (const coin of await liveCoins(client, world, coins)) {
        await client.query(
          `INSERT INTO price_history (coin_id, cycle_id, price, created_at, source)
           SELECT coin_id, NULL, current_price, $2, 'MARKET_TICK' FROM coins WHERE coin_id = $1`,
          [coin.coinId, new Date(nowMs).toISOString()]
        );
      }
    }
    await audit(client, 'history.clear', { price, market });
  });
}

// A fresh market for the coins that are alive: new prices, no events, a
// Director starting over, and optionally empty histories and fresh accounts.
// Dead coins stay dead: replacements are matched one-for-one against deaths.
function resetMarket(options = {}) {
  const { prices = 'base', min, max, setAsBase, clearPriceHistory = true, clearMarketHistory = true, resetPlayers = false, resetBots = false } = options;
  return marketTransaction(async (ctx) => {
    const { client, world } = ctx;
    await clearHistory(client, { price: clearPriceHistory === true, market: clearMarketHistory === true });
    for (const table of ['persistent_coin_events', 'director_control_state', 'director_decision_history']) {
      await client.query(`DELETE FROM ${table} WHERE world_id = $1`, [world.worldId]);
    }
    const repriced = await repriceAll(ctx, { mode: prices, min, max, setAsBase });
    let accounts = 0;
    if (resetPlayers === true) accounts += await resetAccountRows(client, world, { who: 'players' });
    if (resetBots === true) accounts += await resetAccountRows(client, world, { who: 'bots' });
    await audit(client, 'market.reset', { ...options, prices: repriced.prices, accounts });
    return { settings: repriced.settings, value: { prices: repriced.prices, accounts } };
  });
}

// --- accounts and users -----------------------------------------------------

function requireCash(cash) {
  requireNumber('Cash', cash, { min: 0, max: MAX_CASH });
  return Math.round(cash * 100) / 100;
}

async function resetAccountRows(client, world, { who, userId = null, cash = PERSISTENT_STARTING_CASH }) {
  const amount = requireCash(cash);
  const { rows } = await client.query(
    `SELECT a.account_id FROM persistent_accounts a JOIN users u ON u.user_id = a.user_id
      WHERE a.world_id = $1 AND ($2::int IS NULL OR a.user_id = $2) AND ($3::boolean IS NULL OR u.is_bot = $3)
      ORDER BY a.account_id FOR UPDATE OF a`,
    [world.worldId, userId, who === 'players' ? false : who === 'bots' ? true : null]
  );
  const ids = rows.map((r) => r.account_id);
  for (const table of ['persistent_holdings', 'persistent_transactions', 'persistent_loans']) {
    await client.query(`DELETE FROM ${table} WHERE account_id = ANY($1::int[])`, [ids]);
  }
  await client.query(
    'UPDATE persistent_accounts SET cash = $2, debt = 0, updated_at = now() WHERE account_id = ANY($1::int[])',
    [ids, amount]
  );
  return ids.length;
}

function resetAccounts({ who, cash } = {}) {
  if (!['players', 'bots', 'all'].includes(who)) throw new AdminInputError('Choose players, bots or all.');
  // marketTransaction, not transaction: trades lock coins before accounts.
  return marketTransaction(async ({ client, world }) => {
    const accounts = await resetAccountRows(client, world, { who, cash });
    await audit(client, 'accounts.reset', { who, cash: cash ?? PERSISTENT_STARTING_CASH, accounts });
    return { value: { accounts } };
  });
}

// Lock order is coins -> accounts -> users: a trade holds its account while
// its foreign keys lock the user, so nothing here may lock a user first.
async function requireUser(client, userId) {
  await client.query('SELECT account_id FROM persistent_accounts WHERE user_id = $1 ORDER BY account_id FOR UPDATE', [userId]);
  const { rows } = await client.query('SELECT user_id, username, is_bot FROM users WHERE user_id = $1', [userId]);
  if (rows.length === 0) throw new AdminInputError('That user does not exist.', 404);
  return rows[0];
}

function resetUser(userId, { cash } = {}) {
  return marketTransaction(async ({ client, world }) => {
    const user = await requireUser(client, userId);
    const accounts = await resetAccountRows(client, world, { userId, cash });
    await audit(client, 'user.reset', { userId, username: user.username });
    return { value: { accounts } };
  });
}

function requireText(name, value, max) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > max) {
    throw new AdminInputError(`${name} must be 1 to ${max} characters.`);
  }
  return value.trim();
}

async function updateUser(userId, patch = {}) {
  const allowed = ['username', 'email', 'password', 'cash', 'disabled'];
  const keys = Object.keys(patch);
  if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) throw new AdminInputError('Nothing valid to change.');
  const sets = [];
  const values = [userId];
  const set = (sql, value) => { values.push(value); sets.push(`${sql} = $${values.length}`); };
  if ('username' in patch) set('username', requireText('Username', patch.username, 50));
  if ('email' in patch) {
    const email = requireText('Email', patch.email, 100);
    if (!email.includes('@')) throw new AdminInputError('Enter a valid email address.');
    set('email', email);
  }
  if ('password' in patch) {
    if (typeof patch.password !== 'string' || patch.password.length < 8 || Buffer.byteLength(patch.password) > 72) {
      throw new AdminInputError('The new password must be 8 to 72 characters.');
    }
    set('password_hash', await bcrypt.hash(patch.password, 10));
  }
  if ('disabled' in patch) {
    if (typeof patch.disabled !== 'boolean') throw new AdminInputError('disabled must be true or false.');
    set('disabled_at', patch.disabled ? new Date().toISOString() : null);
  }
  const cash = 'cash' in patch ? requireCash(patch.cash) : null;
  try {
    return await transaction(async (client) => {
      const user = await requireUser(client, userId);
      // A bot is found by its roster username and never logs in.
      if (user.is_bot && keys.some((k) => k !== 'cash')) throw new AdminInputError('Only cash can be changed on a bot.');
      if (cash !== null) {
        const world = await persistentWorld.resolveActiveWorld(client);
        await client.query(
          `INSERT INTO persistent_accounts (world_id, user_id, starting_cash, cash) VALUES ($1, $2, $3, $4)
           ON CONFLICT (world_id, user_id) DO UPDATE SET cash = EXCLUDED.cash, updated_at = now()`,
          [world.worldId, userId, PERSISTENT_STARTING_CASH, cash]
        );
      }
      if (sets.length > 0) await client.query(`UPDATE users SET ${sets.join(', ')}, updated_at = now() WHERE user_id = $1`, values);
      await audit(client, 'user.update', { userId, username: user.username, ...patch, ...('password' in patch ? { password: 'changed' } : {}) });
    });
  } catch (err) {
    if (err.code === '23505') throw new AdminInputError('That username or email is already taken.', 409);
    throw err;
  }
}

// Permanent. Users with immutable round results cannot be removed from the
// database, so their identity is erased and the login disabled instead.
function deleteUser(userId) {
  return marketTransaction(async ({ client }) => {
    const user = await requireUser(client, userId);
    if (user.is_bot) throw new AdminInputError('Bots cannot be deleted; reset them instead.');
    // Accounts are locked; now stop signup provisioning from adding another.
    await client.query('SELECT 1 FROM users WHERE user_id = $1 FOR UPDATE', [userId]);
    for (const table of ['persistent_holdings', 'persistent_transactions', 'persistent_loans', 'persistent_accounts']) {
      await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    }
    let outcome = 'deleted';
    await client.query('SAVEPOINT remove_user');
    try {
      await client.query('DELETE FROM users WHERE user_id = $1', [userId]);
    } catch (err) {
      if (err.code !== '23503') throw err;
      await client.query('ROLLBACK TO SAVEPOINT remove_user');
      await client.query(
        `UPDATE users SET username = $2, email = $3, password_hash = $4, funds = 0, disabled_at = now(), updated_at = now() WHERE user_id = $1`,
        [userId, `deleted_${userId}`, `deleted_${userId}@deleted.invalid`, await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10)]
      );
      outcome = 'anonymised';
    }
    await audit(client, 'user.delete', { userId, outcome });
    return { value: { outcome } };
  });
}

// --- read model -------------------------------------------------------------

async function getState() {
  const client = await db.getClient();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const world = await persistentWorld.resolveActiveWorld(client);
    const settings = await adminSettings.loadAdminSettings(client);
    const nowMs = Date.now();
    const marketNowMs = adminSettings.marketNowMs(settings, nowMs);
    const id = [world.worldId];
    const { rows: control } = await client.query(
      `SELECT mode, intensity, started_at, ends_at, reason,
              golden_coin_id, golden_expires_at, demon_coin_id, demon_expires_at
         FROM director_control_state WHERE world_id = $1`, id);
    const { rows: climate } = await client.query('SELECT regime, intensity FROM market_director_state WHERE world_id = $1', id);
    const { rows: coins } = await client.query(
      `SELECT c.coin_id, c.name, c.symbol, c.current_price, c.cycle_baseline_price, s.archetype, s.condition,
              (SELECT count(*)::int FROM persistent_coin_events e
                WHERE e.world_id = $1 AND e.coin_id = c.coin_id AND e.starts_at <= now() AND e.ends_at > now()) AS events
         FROM coins c JOIN market_coin_state s ON s.coin_id = c.coin_id AND s.world_id = $1
        WHERE NOT c.retired AND s.status = 'ALIVE' ORDER BY c.coin_id`, id);
    const { rows: counts } = await client.query(
      `SELECT (SELECT count(*)::int FROM market_coin_state WHERE world_id = $1 AND status = 'DEAD') AS dead,
              (SELECT count(*)::int FROM price_history) AS price_history,
              (SELECT count(*)::int FROM market_history) AS market_history`, id);
    const { rows: users } = await client.query(
      `SELECT u.user_id, u.username, u.email, u.is_bot, u.created_at, u.disabled_at, a.cash, a.debt,
              COALESCE((SELECT sum(h.quantity * c.current_price) FROM persistent_holdings h
                          JOIN coins c ON c.coin_id = h.coin_id WHERE h.account_id = a.account_id), 0) AS holdings
         FROM users u LEFT JOIN persistent_accounts a ON a.user_id = u.user_id AND a.world_id = $1
        ORDER BY u.is_bot, u.user_id`, id);
    const { rows: log } = await client.query('SELECT action, details, created_at FROM admin_audit_log ORDER BY audit_id DESC LIMIT 30');
    await client.query('COMMIT');

    const decision = control[0] ? {
      goldenCoinId: control[0].golden_coin_id, goldenExpiresAt: control[0].golden_expires_at,
      demonCoinId: control[0].demon_coin_id, demonExpiresAt: control[0].demon_expires_at
    } : null;
    const roles = adminSettings.effectiveRoles(settings, decision, nowMs);
    const manual = new Map(settings.roles
      .filter((r) => r.untilMs === null || r.untilMs > nowMs).map((r) => [r.coinId, r]));
    const forced = adminSettings.regimeSpanAt(settings, marketNowMs);
    return {
      serverTime: new Date(nowMs).toISOString(),
      settings: Object.fromEntries(TUNABLE.map((k) => [k, settings[k]])),
      limits: LIMITS,
      director: control[0] ? {
        mode: control[0].mode, intensity: control[0].intensity, endsAt: control[0].ends_at, reason: control[0].reason
      } : null,
      directorOverride: adminSettings.activeDirectorOverride(settings, nowMs),
      climate: forced ? { regime: forced.regime, intensity: forced.intensity, forced: true }
        : climate[0] ? { ...climate[0], forced: false } : null,
      coins: coins.map((c) => ({
        coinId: c.coin_id, name: c.name, symbol: c.symbol, archetype: c.archetype,
        price: parseFloat(c.current_price), basePrice: parseFloat(c.cycle_baseline_price),
        condition: c.condition, events: c.events,
        role: roles.golden.has(c.coin_id) ? 'GOLDEN' : roles.demon.has(c.coin_id) ? 'DEMON' : null,
        manualRole: manual.get(c.coin_id) || null
      })),
      counts: { dead: counts[0].dead, priceHistory: counts[0].price_history, marketHistory: counts[0].market_history },
      users: users.map((u) => ({
        userId: u.user_id, username: u.username, email: u.email, isBot: u.is_bot, createdAt: u.created_at,
        disabled: u.disabled_at !== null, cash: u.cash === null ? null : parseFloat(u.cash),
        debt: parseFloat(u.debt || 0), holdings: Math.round(parseFloat(u.holdings) * 100) / 100
      })),
      audit: log
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  updateSettings, setDirectorMode, setClimate, setRoles,
  updateCoin, resetPrices, clearHistories, resetMarket,
  resetAccounts, resetUser, updateUser, deleteUser, getState
};
