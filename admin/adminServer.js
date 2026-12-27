const logger = require('../utils/logger');
const { createAdminApp } = require('./adminApp');

const DEFAULT_ADMIN_PORT = 3230;

// Loopback only, always: Tailscale Serve is the one way in from outside. A
// failure here (port taken) must never take the game down with it.
function startAdminServer(port = Number(process.env.ADMIN_PORT) || DEFAULT_ADMIN_PORT) {
  const server = createAdminApp().listen(port, '127.0.0.1', () => {
    logger.log(`[ADMIN] Admin panel listening on 127.0.0.1:${server.address().port}`);
  });
  server.on('error', (err) => logger.error('[ADMIN] Admin panel did not start:', err.message));
  return server;
}

module.exports = { startAdminServer };
