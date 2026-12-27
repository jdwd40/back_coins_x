// The admin panel's own HTTP app. It is NEVER mounted on the public API: it
// listens on loopback only (admin/adminServer.js) and is reached through
// Tailscale Serve, so jdwd40.com has no admin route to find.

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../db/connection');
const logger = require('../utils/logger');
const { getJwtSecret } = require('../utils/jwtSecret');
const service = require('../game/adminService');
const { AdminInputError } = require('../game/adminSettings');
const marketSimulator = require('../models/market-simulator');

const COOKIE = 'coins_admin';
const SESSION_HOURS = 12;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

async function loadPasswordHash() {
  const { rows } = await db.query('SELECT password_hash FROM admin_credentials WHERE id = 1');
  return rows.length === 0 ? null : rows[0].password_hash;
}

// Derived, so a player token can never verify here and changing the admin
// password signs every admin session out.
function sessionKey(passwordHash) {
  return crypto.createHmac('sha256', getJwtSecret()).update(`coins-admin-session:${passwordHash}`).digest('hex');
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === COOKIE) return value.join('=');
  }
  return null;
}

function setCookie(res, value, maxAgeSeconds) {
  res.set('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`);
}

function createAdminApp({ simulator = marketSimulator } = {}) {
  const app = express();
  app.disable('x-powered-by');
  let failures = [];

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    next();
  });
  app.use(express.static(path.join(__dirname, 'public')));

  const api = express.Router();
  api.use(express.json({ limit: '50kb' }));
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Another site cannot send a custom header without a CORS grant, and this
    // app grants none, so this blocks cross-site writes.
    if (req.method !== 'GET' && req.get('X-Admin-Request') !== '1') {
      return res.status(403).json({ error: 'Request blocked.' });
    }
    next();
  });
  const route = (handler) => async (req, res, next) => {
    try { await handler(req, res); } catch (err) { next(err); }
  };

  api.post('/login', route(async (req, res) => {
    const now = Date.now();
    failures = failures.filter((at) => now - at < FAILURE_WINDOW_MS);
    if (failures.length >= MAX_FAILURES) {
      return res.status(429).json({ error: 'Too many wrong passwords. Wait 15 minutes and try again.' });
    }
    // Counted before the slow check, so parallel guesses cannot slip through.
    failures.push(now);
    const hash = await loadPasswordHash();
    if (hash === null) {
      return res.status(503).json({ error: 'No admin password is set yet. Run "npm run admin:set-password" on the server.' });
    }
    const password = req.body && req.body.password;
    if (typeof password !== 'string' || !(await bcrypt.compare(password, hash))) {
      return res.status(401).json({ error: 'Wrong password.' });
    }
    failures = [];
    setCookie(res, jwt.sign({ role: 'admin' }, sessionKey(hash), { expiresIn: `${SESSION_HOURS}h` }), SESSION_HOURS * 3600);
    res.json({ ok: true });
  }));

  api.use(async (req, res, next) => {
    const token = readCookie(req);
    try {
      const hash = token ? await loadPasswordHash() : null;
      if (hash === null) throw new Error('no session');
      jwt.verify(token, sessionKey(hash), { algorithms: ['HS256'] });
    } catch (_) {
      return res.status(401).json({ error: 'Log in to continue.' });
    }
    next();
  });

  api.post('/logout', (req, res) => { setCookie(res, '', 0); res.json({ ok: true }); });
  api.get('/state', route(async (req, res) => res.json(await service.getState())));

  const idOf = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw new AdminInputError('Invalid id.');
    return id;
  };
  const action = (run) => route(async (req, res) => {
    const result = await run(req);
    res.json({ ok: true, result: result ?? null });
  });
  api.patch('/settings', action(async (req) => {
    const settings = await service.updateSettings(req.body);
    simulator.setUpdateInterval(settings.tickIntervalMs);
  }));
  api.post('/director/mode', action((req) => service.setDirectorMode(req.body)));
  api.post('/director/climate', action((req) => service.setClimate(req.body)));
  api.put('/roles', action((req) => service.setRoles(req.body)));
  api.patch('/coins/:id', action((req) => service.updateCoin(idOf(req), req.body)));
  api.post('/coins/reprice', action((req) => service.resetPrices(req.body)));
  api.post('/history/clear', action((req) => service.clearHistories(req.body)));
  api.post('/market/reset', action((req) => service.resetMarket(req.body)));
  api.post('/accounts/reset', action((req) => service.resetAccounts(req.body)));
  api.patch('/users/:id', action((req) => service.updateUser(idOf(req), req.body)));
  api.post('/users/:id/reset', action((req) => service.resetUser(idOf(req), req.body)));
  api.delete('/users/:id', action((req) => service.deleteUser(idOf(req))));
  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  app.use('/api', api);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AdminInputError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(400).json({ error: 'Invalid request.' });
    logger.error('[ADMIN] Request failed:', err);
    res.status(500).json({ error: 'Something went wrong on the server, and nothing was changed.' });
  });
  return app;
}

module.exports = { createAdminApp };
