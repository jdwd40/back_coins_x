// Admin panel: settings maths, every admin action against the real writer, and
// the login boundary, on the disposable test database.
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../db/connection');
const app = require('../app');
const adminSettings = require('../game/adminSettings');
const service = require('../game/adminService');
const persistentWorld = require('../game/persistentWorld');
const economy = require('../game/persistentEconomy');
const bots = require('../game/persistentBotProvisioning');
const { getPersistentRuntime } = require('../game/persistentRuntimeService');
const { getPersistentMarketSignals } = require('../game/persistentMarketSignalsService');
const { loadPersistentBotMarketSnapshot } = require('../game/persistentBots');
const { verifyGameSchema } = require('../db/verify-game-schema');
const { runMigrations } = require('../db/migrate');
const simulator = require('../models/market-simulator');
const { createAdminApp } = require('../admin/adminApp');

jest.setTimeout(120000);
const { DEFAULT_SETTINGS } = adminSettings;
const HOUR = 3600000;
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await rows(sql, params))[0];
const settingsNow = () => adminSettings.loadAdminSettings(db);

// A batch strictly after "now", proven to have committed.
let batchMs;
async function batch(stepMs = 30000) {
  const before = (await one('SELECT count(*)::int n FROM market_history')).n;
  batchMs = Math.max(batchMs, Date.now()) + stepMs;
  await simulator.updateAllPrices({ nowMs: batchMs });
  expect((await one('SELECT count(*)::int n FROM market_history')).n).toBe(before + 1);
  return batchMs;
}
const prices = async () => new Map((await rows('SELECT coin_id, current_price FROM coins WHERE NOT retired'))
  .map((r) => [r.coin_id, parseFloat(r.current_price)]));

let world;
beforeEach(async () => {
  simulator.stop();
  simulator.priceUpdateInterval = 30000;
  world = await persistentWorld.provisionWorld(db, { seed: 'admin-suite', epochStartedAt: new Date(Date.now() - HOUR) });
  batchMs = Date.now() - 60000;
  await simulator.updateAllPrices({ nowMs: batchMs });
});

describe('settings maths', () => {
  test('defaults are an identity', () => {
    expect(adminSettings.marketNowMs(DEFAULT_SETTINGS, 12345)).toBe(12345);
    expect(adminSettings.engineConfig(DEFAULT_SETTINGS)).toBe(require('../game/simulationConfig').DEFAULT_SIMULATION_CONFIG);
  });

  test('market time is continuous and monotonic through speed changes and pauses', () => {
    let s = adminSettings.withClockChange(DEFAULT_SETTINGS, { speed: 4 }, 1000);
    expect(adminSettings.marketNowMs(s, 1000)).toBe(1000);
    expect(adminSettings.marketNowMs(s, 2000)).toBe(5000);
    s = adminSettings.withClockChange(s, { paused: true }, 2000);
    expect(adminSettings.marketNowMs(s, 9000)).toBe(5000);
    s = adminSettings.withClockChange(s, { paused: false, speed: 0.5 }, 9000);
    expect(adminSettings.marketNowMs(s, 11000)).toBe(6000);
  });

  test('real time is recovered from market time across speeds and pauses', () => {
    let s = adminSettings.withClockChange(DEFAULT_SETTINGS, { speed: 20 }, 1000000);
    s = adminSettings.withClockChange(s, { paused: true }, 1010000);
    s = adminSettings.withClockChange(s, { paused: false, speed: 0.1 }, 9000000);
    for (const real of [900000, 1000500, 1005000, 9000000, 9500000]) {
      const at = real < 1000000 ? real : real < 1010000 ? 1000000 + (real - 1000000) * 20 : 1200000 + (real - 9000000) * 0.1;
      expect(adminSettings.realMsAt(s, at)).toBeCloseTo(real, 3);
    }
  });

  test('climates still in use by a running price cycle are never forgotten', () => {
    let s = DEFAULT_SETTINGS;
    for (let i = 0; i < 40; i += 1) s = adminSettings.withRegime(s, { regime: 'BUST', intensity: i / 40 }, 1000 + i * 60000);
    expect(adminSettings.regimeSpanAt(s, 1500).intensity).toBe(0);
    s = adminSettings.withRegime(s, null, 30 * 24 * HOUR);
    expect(adminSettings.regimeSpanAt(s, 1500).intensity).toBe(0);
    expect(adminSettings.regimeSpanAt(s, 31 * 24 * HOUR)).toBeNull();
  });

  test('an expired Director pick is not a role', () => {
    const roles = adminSettings.effectiveRoles(DEFAULT_SETTINGS, { goldenCoinId: 1, goldenExpiresAt: new Date(5000), demonCoinId: 2, demonExpiresAt: new Date(1) }, 1000);
    expect([[...roles.golden], [...roles.demon]]).toEqual([[1], []]);
  });

  test('a single-event cap balances directions across coins', () => {
    const { planAdaptiveEventTargets } = require('../game/adaptiveDirectorEventPlan');
    const plan = planAdaptiveEventTargets({
      decision: { mode: 'NORMAL', intensity: 0, decisionIndex: 0 },
      observation: { coins: [1, 2, 3, 4].map((coinId) => ({ coinId })), macro: { environment: { positiveEventBias: 0, negativeEventBias: 0 } } },
      config: adminSettings.engineConfig({ ...DEFAULT_SETTINGS, maxEventsPerCoin: 1 })
    });
    expect(plan.map((p) => p.targetPositive - p.targetNegative)).toEqual([-1, 1, -1, 1]);
  });

  test.each([{ speed: 0 }, { speed: 'fast' }, { tickIntervalMs: 500 }, { maxEventsPerCoin: 99 }, { paused: 1 }, { roles: [] }, { nope: 1 }])(
    'rejects %j', async (patch) => {
      await expect((async () => service.updateSettings(patch))()).rejects.toThrow(adminSettings.AdminInputError);
      expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
    });
});

describe('price speed', () => {
  test.each([0.1, 20])('the writer, bots and replacements keep working at %sx', async (speed) => {
    await service.updateSettings({ speed });
    const real = await batch(HOUR);
    const settings = await settingsNow();
    const market = adminSettings.marketNowMs(settings, real);
    const { rows: cps } = await db.query('SELECT checkpoint_ms FROM market_price_checkpoints');
    expect(new Set(cps.map((c) => Number(c.checkpoint_ms)))).toEqual(new Set([market]));
    expect(Math.abs((market - settings.clock.marketMs) / (real - settings.clock.realMs) - speed)).toBeLessThan(0.001);

    const snapshot = await loadPersistentBotMarketSnapshot({ world, nowMs: real + 1000 });
    expect(snapshot.failures).toEqual([]);

    // A replacement introduced now must be priceable by the next batch.
    await db.query("UPDATE coins SET current_price = 0 WHERE coin_id = 1");
    await db.query("UPDATE market_coin_state SET status = 'DEAD', died_at = $1 WHERE coin_id = 1", [new Date(real - 48 * HOUR)]);
    const { reconcilePersistentReplacements } = require('../game/persistentReplacementRuntime');
    const result = await reconcilePersistentReplacements({ nowMs: real + 1000 });
    expect(result.inserted).toHaveLength(1);
    await batch();
    await batch();
  });

  test('pause freezes prices and resume continues without a jump in market time', async () => {
    await service.updateSettings({ paused: true });
    const before = await prices();
    const history = (await one('SELECT count(*)::int n FROM price_history')).n;
    await simulator.updateAllPrices({ nowMs: Date.now() + 5 * HOUR });
    expect(await prices()).toEqual(before);
    expect((await one('SELECT count(*)::int n FROM price_history')).n).toBe(history);
    await service.updateSettings({ paused: false });
    await batch();
  });

  test('a new update interval reaches the running writer', async () => {
    await service.updateSettings({ tickIntervalMs: 15000 });
    await batch();
    expect(simulator.priceUpdateInterval).toBe(15000);
  });
});

describe('Director, climate, roles and events', () => {
  test('a forced mode holds, is idempotent, and releases on the next batch', async () => {
    await batch(); // the Director's first golden/demon picks
    await service.setDirectorMode({ mode: 'BUST', intensity: 0.8 });
    await batch();
    const first = await one('SELECT * FROM director_control_state');
    expect(first).toMatchObject({ mode: 'BUST', direction: 'NEGATIVE', intensity: 0.8, reason: 'admin override' });
    await batch();
    expect((await one('SELECT * FROM director_control_state')).decision_index).toBe(first.decision_index);
    await batch(HOUR); // renewed past its window
    expect((await one('SELECT * FROM director_control_state')).mode).toBe('BUST');
    await service.setDirectorMode({ mode: null });
    await batch();
    expect((await one('SELECT * FROM director_control_state')).reason).not.toBe('admin override');
  });

  test('a timed mode expires by itself', async () => {
    await service.setDirectorMode({ mode: 'BOOM', intensity: 1, minutes: 5 });
    await batch();
    expect((await one('SELECT mode FROM director_control_state')).mode).toBe('BOOM');
    await batch(6 * 60000);
    expect((await one('SELECT reason FROM director_control_state')).reason).not.toBe('admin override');
  });

  test('a forced climate reaches the engine and players, then is released', async () => {
    await service.setClimate({ regime: 'GOLDEN_AGE', intensity: 1 });
    await batch();
    expect((await getPersistentMarketSignals()).director).toEqual({ regime: 'GOLDEN_AGE', intensity: 1 });
    await service.setClimate({ regime: null });
    await batch();
    const stored = await one('SELECT regime, intensity FROM market_director_state');
    expect((await getPersistentMarketSignals()).director.regime).toBe(stored.regime);
  });

  test('several golden and demon coins get their own event bias', async () => {
    await service.updateSettings({ autoRoles: false, maxEventsPerCoin: 6 });
    await service.setRoles({ roles: [1, 2, 3].map((coinId) => ({ coinId, role: 'GOLDEN' })).concat([4, 5].map((coinId) => ({ coinId, role: 'DEMON' }))) });
    await service.setDirectorMode({ mode: 'NORMAL' });
    await batch(HOUR);
    const sources = await rows(`SELECT DISTINCT coin_id, source FROM persistent_coin_events WHERE source IN ('GOLDEN','DEMON') AND ends_at > $1 ORDER BY coin_id`, [new Date(batchMs)]);
    expect(sources).toEqual([1, 2, 3].map((coin_id) => ({ coin_id, source: 'GOLDEN' })).concat([4, 5].map((coin_id) => ({ coin_id, source: 'DEMON' }))));
    const { director } = await getPersistentRuntime();
    expect(director.goldenCoinIds).toEqual([1, 2, 3]);
    expect(director.demonCoinIds).toEqual([4, 5]);
    expect(director.goldenCoinId).toBeNull();
  });

  test('the public payload is unchanged while the admin controls no roles', async () => {
    expect((await getPersistentRuntime()).director).not.toHaveProperty('goldenCoinIds');
  });

  test('a dead or unknown coin cannot be given a role', async () => {
    await expect(service.setRoles({ roles: [{ coinId: 999, role: 'GOLDEN' }] })).rejects.toThrow(/not a live coin/);
  });

  test.each([[0], [1], [2], [12]])('never more than %i active events per coin', async (cap) => {
    await db.query('DELETE FROM persistent_coin_events');
    await service.updateSettings({ maxEventsPerCoin: cap, baseEventsPerSide: 6 });
    await batch();
    const counts = await rows('SELECT count(*)::int n FROM persistent_coin_events GROUP BY coin_id');
    expect(Math.max(0, ...counts.map((c) => c.n))).toBe(cap);
  });

  test('the deploy schema check still passes after the cap was raised and lowered', async () => {
    await service.updateSettings({ maxEventsPerCoin: 12, baseEventsPerSide: 6 });
    await batch();
    await service.updateSettings({ maxEventsPerCoin: 2 });
    await batch();
    expect((await verifyGameSchema()).problems).toEqual([]);
  });

  test('deaths can be switched off', async () => {
    const death = require('../game/persistentCoinDeath');
    jest.spyOn(death, 'decideAuthoritativePersistentDeath').mockReturnValue({ shouldDie: true });
    await service.updateSettings({ deathsEnabled: false });
    await batch();
    expect((await one("SELECT count(*)::int n FROM market_coin_state WHERE status = 'DEAD'")).n).toBe(0);
  });
});

describe('coin prices', () => {
  const near = (actual, expected) => expect(Math.abs(actual / expected - 1)).toBeLessThan(0.25);

  test('a set price survives the next batches instead of snapping back', async () => {
    await service.updateCoin(1, { price: 500, basePrice: 450 });
    expect((await prices()).get(1)).toBe(500);
    await batch(1000);
    near((await prices()).get(1), 500);
    await batch();
    near((await prices()).get(1), 500);
    expect(parseFloat((await one('SELECT cycle_baseline_price p FROM coins WHERE coin_id = 1')).p)).toBe(450);
  });

  test('reset to base moves every live coin and does not look like a crash to the Director', async () => {
    await service.resetPrices({ mode: 'random', min: 1000, max: 2000 });
    for (const p of (await prices()).values()) { expect(p).toBeGreaterThanOrEqual(1000); expect(p).toBeLessThanOrEqual(2000); }
    await batch();
    await service.resetPrices({ mode: 'base' });
    const base = await rows('SELECT coin_id, cycle_baseline_price p FROM coins WHERE NOT retired');
    const now = await prices();
    for (const b of base) expect(now.get(b.coin_id)).toBe(parseFloat(b.p));
    await batch();
    expect((await one('SELECT mode FROM director_control_state')).mode).toBe('NORMAL');
    expect((await one("SELECT count(*)::int n FROM market_coin_state WHERE status = 'DEAD'")).n).toBe(0);
  });

  test('randomise can become the new base, and bad ranges change nothing', async () => {
    const before = await prices();
    await expect(service.resetPrices({ mode: 'random', min: 5, max: 1 })).rejects.toThrow(/highest/);
    await expect(service.resetPrices({ mode: 'random', min: 0, max: 1 })).rejects.toThrow();
    expect(await prices()).toEqual(before);
    await service.resetPrices({ mode: 'random', min: 1, max: 9, setAsBase: true });
    expect((await one('SELECT count(*)::int n FROM coins WHERE NOT retired AND current_price <> cycle_baseline_price')).n).toBe(0);
  });

  test('players and bots never see an admin price change as a market move', async () => {
    await service.updateCoin(1, { price: 5000 });
    const now = new Date(Date.now() + 1000);
    const signal = (await getPersistentMarketSignals({ now })).coins.find((c) => c.coinId === 1);
    expect(signal).toMatchObject({ currentPrice: 5000, recentChangePct: null });
    const seen = (await loadPersistentBotMarketSnapshot({ world, nowMs: now.getTime() })).coins.find((c) => c.coinId === 1);
    expect(seen).toMatchObject({ recentChangePct: null, history: [5000] });
  });

  test('a batch that waited behind a price change still runs', async () => {
    const original = db.getClient;
    let first = true;
    jest.spyOn(db, 'getClient').mockImplementation(async () => {
      if (first) {
        first = false; // the writer has read its clock; the admin gets in first
        await new Promise((r) => setTimeout(r, 20));
        await service.updateCoin(1, { price: 50 });
      }
      return original();
    });
    const before = (await one('SELECT count(*)::int n FROM market_history')).n;
    await simulator.updateAllPrices();
    expect((await one('SELECT count(*)::int n FROM market_history')).n).toBe(before + 1);
  });

  test('a dead coin cannot be repriced', async () => {
    await db.query('UPDATE coins SET current_price = 0 WHERE coin_id = 1');
    await db.query("UPDATE market_coin_state SET status = 'DEAD', died_at = now() WHERE coin_id = 1");
    await expect(service.updateCoin(1, { price: 5 })).rejects.toThrow(/not live/);
    await service.resetPrices({ mode: 'base' });
    expect((await prices()).get(1)).toBe(0);
  });
});

describe('history, market and accounts', () => {
  async function trade() {
    const [bot] = await bots.ensureBotsProvisioned();
    await economy.buyPersistentTrade({ userId: 1, coinId: 2, quantity: '10' });
    await economy.buyPersistentTrade({ userId: bot.userId, coinId: 2, quantity: '10' });
    return bot.userId;
  }
  const cash = async (id) => parseFloat((await one('SELECT cash FROM persistent_accounts WHERE user_id = $1', [id])).cash);

  test('clearing one history leaves the other', async () => {
    const live = (await prices()).size;
    await service.clearHistories({ price: true });
    expect((await one('SELECT count(*)::int n FROM price_history')).n).toBe(live);
    expect((await one('SELECT count(*)::int n FROM market_history')).n).toBe(1);
    await service.clearHistories({ market: true });
    expect((await one('SELECT count(*)::int n FROM market_history')).n).toBe(0);
    await batch();
  });

  test('a market reset starts clean and the writer continues', async () => {
    const botId = await trade();
    await service.updateCoin(2, { price: 777 });
    await service.resetMarket({ prices: 'base', resetPlayers: true });
    expect((await one('SELECT count(*)::int n FROM persistent_coin_events')).n).toBe(0);
    expect((await one('SELECT count(*)::int n FROM director_decision_history')).n).toBe(0);
    expect(await cash(1)).toBe(10000);
    expect(await cash(botId)).toBeLessThan(10000);
    await batch();
    expect((await verifyGameSchema()).problems).toEqual([]);
  });

  test('players and bots reset separately and can trade again', async () => {
    const botId = await trade();
    await service.resetAccounts({ who: 'bots' });
    expect(await cash(botId)).toBe(10000);
    expect(await cash(1)).toBeLessThan(10000);
    await service.resetAccounts({ who: 'players', cash: 2500 });
    expect(await cash(1)).toBe(2500);
    expect((await one('SELECT count(*)::int n FROM persistent_holdings')).n).toBe(0);
    await economy.buyPersistentTrade({ userId: 1, coinId: 2, quantity: '1' });
  });

  test('a failed action rolls back completely', async () => {
    await trade();
    await batch();
    const before = await one('SELECT count(*)::int n FROM price_history');
    await expect(service.resetMarket({ prices: 'random', min: 9, max: 1 })).rejects.toThrow();
    expect(await one('SELECT count(*)::int n FROM price_history')).toEqual(before);
    expect((await one('SELECT count(*)::int n FROM persistent_coin_events')).n).toBeGreaterThan(0);
  });
});

describe('users', () => {
  test('disabling blocks login and existing sessions; enabling restores them', async () => {
    const { email } = await one('SELECT email FROM users WHERE user_id = 1');
    const login = () => request(app).post('/api/users/login').send({ email, password: 'password123' });
    const first = await login();
    expect(first.status).toBe(200);
    expect(JSON.stringify(first.body)).not.toContain('disabled_at');
    const profile = () => request(app).get('/api/users/1').set('Authorization', `Bearer ${first.body.token}`);
    expect((await profile()).status).toBe(200);
    await service.updateUser(1, { disabled: true });
    expect((await profile()).status).toBe(401);
    expect((await login()).status).toBe(401);
    await service.updateUser(1, { disabled: false });
    expect((await profile()).status).toBe(200);
  });

  test('editing a player during a trade cannot deadlock', async () => {
    await economy.provisionPersistentAccount({ userId: 1 });
    const trade = await db.getClient(); // same lock order as a real trade
    try {
      await trade.query('BEGIN');
      const { rows: [account] } = await trade.query('SELECT * FROM persistent_accounts WHERE user_id = 1 FOR UPDATE');
      const edit = service.updateUser(1, { username: 'edited', cash: 5 });
      await new Promise((r) => setTimeout(r, 200));
      await trade.query(
        `INSERT INTO persistent_transactions (account_id, world_id, user_id, coin_id, type, quantity, price, total_amount)
         VALUES ($1, $2, 1, 1, 'BUY', 1, 1, 1)`, [account.account_id, account.world_id]);
      await trade.query('COMMIT');
      await edit;
    } finally {
      trade.release();
    }
    expect((await one('SELECT username FROM users WHERE user_id = 1')).username).toBe('edited');
  });

  test('edits apply, duplicates are refused and passwords never reach the log', async () => {
    await service.updateUser(1, { username: 'renamed', cash: 42.5, password: 'a-new-password' });
    const user = await one('SELECT username, password_hash FROM users WHERE user_id = 1');
    expect(user.username).toBe('renamed');
    expect(await bcrypt.compare('a-new-password', user.password_hash)).toBe(true);
    await expect(service.updateUser(2, { username: 'renamed' })).rejects.toMatchObject({ status: 409 });
    expect(JSON.stringify(await rows('SELECT * FROM admin_audit_log'))).not.toContain('a-new-password');
  });

  test('delete removes a normal user and anonymises one with permanent results', async () => {
    await economy.provisionPersistentAccount({ userId: 2 });
    expect(await service.deleteUser(2)).toEqual({ outcome: 'deleted' });
    expect(await one('SELECT 1 FROM users WHERE user_id = 2')).toBeUndefined();
    await db.query('CREATE TABLE IF NOT EXISTS admin_fk_probe (user_id int REFERENCES users(user_id))');
    try {
      await db.query('INSERT INTO admin_fk_probe VALUES (1)');
      expect(await service.deleteUser(1)).toEqual({ outcome: 'anonymised' });
      expect(await one('SELECT username, email FROM users WHERE user_id = 1')).toEqual({ username: 'deleted_1', email: 'deleted_1@deleted.invalid' });
    } finally {
      await db.query('DROP TABLE admin_fk_probe');
    }
  });

  test('deleting a player waits for a signup still opening their account', async () => {
    const signup = await db.getClient();
    try {
      await signup.query('BEGIN');
      await economy.provisionPersistentAccount({ userId: 2, queryable: signup });
      const removal = service.deleteUser(2);
      await new Promise((r) => setTimeout(r, 200));
      await signup.query('COMMIT');
      expect(await removal).toEqual({ outcome: 'deleted' });
    } finally {
      signup.release();
    }
  });

  test('bots cannot be renamed or deleted', async () => {
    const [bot] = await bots.ensureBotsProvisioned();
    await expect(service.updateUser(bot.userId, { username: 'x' })).rejects.toThrow(/bot/);
    await expect(service.deleteUser(bot.userId)).rejects.toThrow(/Bots/);
  });
});

describe('access', () => {
  const PASSWORD = 'correct horse battery';
  const setPassword = async (p) => db.query(
    'INSERT INTO admin_credentials (id, password_hash) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash', [await bcrypt.hash(p, 4)]);
  const login = (a, password) => request(a).post('/api/login').set('X-Admin-Request', '1').send({ password });

  test('the public app has no admin routes', async () => {
    for (const path of ['/admin', '/api/admin', '/api/state', '/api/login']) {
      expect((await request(app).get(path)).status).toBe(404);
    }
  });

  test('nobody gets in without a configured password', async () => {
    expect((await login(createAdminApp(), PASSWORD)).status).toBe(503);
  });

  test('login, use, cross-site block and sign-out on password change', async () => {
    await setPassword(PASSWORD);
    const simulator = { setUpdateInterval: jest.fn() };
    const admin = createAdminApp({ simulator });
    expect((await request(admin).get('/api/state')).status).toBe(401);
    expect((await login(admin, 'wrong')).status).toBe(401);
    const ok = await login(admin, PASSWORD);
    expect(ok.status).toBe(200);
    const cookie = ok.headers['set-cookie'][0];
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    const session = cookie.split(';')[0];
    const state = await request(admin).get('/api/state').set('Cookie', session);
    expect(state.status).toBe(200);
    expect(JSON.stringify(state.body)).not.toMatch(/password_hash|admin-suite/);
    const patch = (r) => r.patch('/api/settings').set('Cookie', session).send({ tickIntervalMs: 20000 });
    expect((await patch(request(admin))).status).toBe(403);
    expect((await patch(request(admin)).set('X-Admin-Request', '1')).status).toBe(200);
    expect(simulator.setUpdateInterval).toHaveBeenCalledWith(20000);
    await setPassword('a different password');
    expect((await request(admin).get('/api/state').set('Cookie', session)).status).toBe(401);
  });

  test('a player token is not an admin session', async () => {
    await setPassword(PASSWORD);
    const token = jwt.sign({ user_id: 1, role: 'admin' }, process.env.JWT_SECRET);
    expect((await request(createAdminApp()).get('/api/state').set('Cookie', `coins_admin=${token}`)).status).toBe(401);
  });

  test('guessing is locked out, including in parallel', async () => {
    await setPassword(PASSWORD);
    const admin = createAdminApp();
    const results = await Promise.all(Array.from({ length: 12 }, () => login(admin, 'nope')));
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    expect((await login(admin, PASSWORD)).status).toBe(429);
  });
});

test('migration 034 is safe to run again over live data', async () => {
  await service.updateSettings({ speed: 2 });
  await runMigrations({ log: () => {} });
  expect((await settingsNow()).speed).toBe(2);
  await db.query('DROP TABLE IF EXISTS schema_migrations');
});
