const db = require('./connection');
const format = require('pg-format');
const bcrypt = require('bcrypt');
const { CurrencyFormatter } = require('../utils/currency-formatter');

const seed = async (shouldEnd = false) => {
  // Hard safety stop: the seed script is destructive (it drops and recreates
  // every table) and must never run against a production database. Production
  // schema changes go through db/migrate.js only.
  if ((process.env.NODE_ENV || 'development') === 'production') {
    throw new Error('db/seed.js is destructive and must never run with NODE_ENV=production. Use db/migrate.js for production schema changes.');
  }

  console.log('🌱 Starting database seeding...');
  
  try {
    const isDev = process.env.NODE_ENV === 'development';

    console.log('📦 Dropping existing tables...');
    // Drop existing tables and sequences
    await db.query(`
      DROP TABLE IF EXISTS "admin_settings" CASCADE;
      DROP TABLE IF EXISTS "admin_credentials" CASCADE;
      DROP TABLE IF EXISTS "admin_audit_log" CASCADE;
      DROP TABLE IF EXISTS "price_history_rollups" CASCADE;
      DROP TABLE IF EXISTS "price_history" CASCADE;
      DROP TABLE IF EXISTS "market_history" CASCADE;
      DROP TABLE IF EXISTS "transactions" CASCADE;
      DROP TABLE IF EXISTS "portfolios" CASCADE;
      DROP TABLE IF EXISTS "coins" CASCADE;
      DROP TABLE IF EXISTS "users" CASCADE;
      DROP TABLE IF EXISTS "coin_statistics" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_bot_ticks" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_bots" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_results" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_cash_events" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_economy_events" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_economy_ticks" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_coin_events" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_market_phases" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_market_state" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_coin_collapses" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_transactions" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_holdings" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_participants" CASCADE;
      DROP TABLE IF EXISTS "coin_collapse_schedule" CASCADE;
      DROP TABLE IF EXISTS "market_price_checkpoints" CASCADE;
      DROP TABLE IF EXISTS "persistent_bot_heartbeat" CASCADE;
      DROP TABLE IF EXISTS "persistent_bot_ticks" CASCADE;
      DROP TABLE IF EXISTS "persistent_coin_events" CASCADE;
      DROP TABLE IF EXISTS "director_control_state" CASCADE;
      DROP TABLE IF EXISTS "director_decision_history" CASCADE;
      DROP TABLE IF EXISTS "persistent_loans" CASCADE;
      DROP TABLE IF EXISTS "persistent_transactions" CASCADE;
      DROP TABLE IF EXISTS "persistent_holdings" CASCADE;
      DROP TABLE IF EXISTS "persistent_accounts" CASCADE;
      DROP TABLE IF EXISTS "market_director_state" CASCADE;
      DROP TABLE IF EXISTS "market_coin_state" CASCADE;
      DROP TABLE IF EXISTS "market_worlds" CASCADE;
      DROP TABLE IF EXISTS "apocalypse_cycles" CASCADE;
      DROP TABLE IF EXISTS "schema_migrations" CASCADE;
      DROP SEQUENCE IF EXISTS users_user_id_seq CASCADE;
      DROP SEQUENCE IF EXISTS coins_coin_id_seq CASCADE;
      DROP SEQUENCE IF EXISTS portfolios_portfolio_id_seq CASCADE;
      DROP SEQUENCE IF EXISTS transactions_transaction_id_seq CASCADE;
      DROP SEQUENCE IF EXISTS price_history_price_history_id_seq CASCADE;
    `);

    console.log('📦 Creating sequences and tables...');
    // Create sequences
    await db.query(`
      CREATE SEQUENCE IF NOT EXISTS users_user_id_seq;
      CREATE SEQUENCE IF NOT EXISTS coins_coin_id_seq;
      CREATE SEQUENCE IF NOT EXISTS portfolios_portfolio_id_seq;
      CREATE SEQUENCE IF NOT EXISTS transactions_transaction_id_seq;
      CREATE SEQUENCE IF NOT EXISTS price_history_price_history_id_seq;
    `);

    // Create tables
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        user_id INTEGER PRIMARY KEY DEFAULT nextval('users_user_id_seq'),
        username VARCHAR(50) UNIQUE NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        funds DECIMAL(18, 2) DEFAULT 1000.00 NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS coins (
        coin_id INTEGER PRIMARY KEY DEFAULT nextval('coins_coin_id_seq'),
        name VARCHAR(50) NOT NULL,
        symbol VARCHAR(10) UNIQUE NOT NULL,
        current_price DECIMAL(18, 2) NOT NULL,
        market_cap DECIMAL(18, 2) NOT NULL,
        circulating_supply INT NOT NULL,
        price_change_24h DECIMAL(10, 2),
        founder VARCHAR(50) NOT NULL,
        date_added TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS portfolios (
        portfolio_id INTEGER PRIMARY KEY DEFAULT nextval('portfolios_portfolio_id_seq'),
        user_id INTEGER REFERENCES users(user_id) ON DELETE CASCADE,
        coin_id INTEGER REFERENCES coins(coin_id) ON DELETE CASCADE,
        quantity DECIMAL(18, 2) DEFAULT 0,
        average_purchase_price DECIMAL(18, 2) DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, coin_id)
      );

      CREATE TABLE IF NOT EXISTS transactions (
        transaction_id INTEGER PRIMARY KEY DEFAULT nextval('transactions_transaction_id_seq'),
        user_id INTEGER REFERENCES users(user_id) ON DELETE CASCADE,
        coin_id INTEGER REFERENCES coins(coin_id) ON DELETE CASCADE,
        type VARCHAR(10) CHECK (type IN ('BUY', 'SELL')) NOT NULL,
        quantity DECIMAL(18, 2) NOT NULL,
        price DECIMAL(18, 2) NOT NULL,
        total_amount DECIMAL(18, 2) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS price_history (
        price_history_id SERIAL PRIMARY KEY,
        coin_id INTEGER REFERENCES coins(coin_id) ON DELETE CASCADE,
        price DECIMAL(20, 2) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS market_history (
        id SERIAL PRIMARY KEY,
        total_value DECIMAL(20, 2) NOT NULL,
        market_trend VARCHAR(20) NOT NULL CHECK (market_trend IN ('STRONG_BOOM', 'MILD_BOOM', 'STRONG_BUST', 'MILD_BUST', 'STABLE')),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS price_history_rollups (
        coin_id INT NOT NULL REFERENCES coins(coin_id) ON DELETE CASCADE,
        interval_type VARCHAR(10) NOT NULL CHECK (interval_type IN ('1m', '5m', '15m', '1h')),
        bucket_start TIMESTAMPTZ NOT NULL,
        open NUMERIC(12, 4) NOT NULL,
        high NUMERIC(12, 4) NOT NULL,
        low NUMERIC(12, 4) NOT NULL,
        close NUMERIC(12, 4) NOT NULL,
        tick_count INT NOT NULL,
        PRIMARY KEY (coin_id, interval_type, bucket_start)
      );

      CREATE TABLE IF NOT EXISTS coin_statistics (
        stat_id SERIAL PRIMARY KEY,
        coin_id INTEGER REFERENCES coins(coin_id) ON DELETE CASCADE,
        all_time_high DECIMAL(18, 2),
        all_time_high_date TIMESTAMP,
        all_time_low DECIMAL(18, 2),
        all_time_low_date TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(coin_id)
      );

      -- Create indexes for better query performance
      CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_coin_id ON transactions(coin_id);
      CREATE INDEX IF NOT EXISTS idx_portfolios_user_id ON portfolios(user_id);
      CREATE INDEX IF NOT EXISTS idx_portfolios_coin_id ON portfolios(coin_id);
      -- Phase 1 improvement: Use covering index for price_history
      CREATE INDEX IF NOT EXISTS idx_price_history_covering ON price_history(coin_id, created_at DESC) INCLUDE (price);
      -- Phase 2 improvement: Index for rollups
      CREATE INDEX IF NOT EXISTS idx_rollups_coin_interval ON price_history_rollups(coin_id, interval_type, bucket_start DESC);
    `);

    // Create cleanup function for price history (Phase 1 improvement)
    await db.query(`
      CREATE OR REPLACE FUNCTION cleanup_price_history() RETURNS void AS $$
      BEGIN
          DELETE FROM price_history WHERE created_at < NOW() - INTERVAL '7 days';
      END;
      $$ LANGUAGE plpgsql;
    `);

    console.log('📦 Applying game-cycle migration (db/migrations/007_create_apocalypse_cycles.sql)...');
    // Keep the test schema's game-cycle DDL sourced from the production migration.
    const gameCycleMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '007_create_apocalypse_cycles.sql'),
      'utf8'
    );
    await db.query(gameCycleMigration);

    console.log('📦 Applying coin-collapse migration (db/migrations/008_create_coin_collapse_schedule.sql)...');
    // Keep the test schema's Core 3 collapse DDL sourced from the production
    // migration as well; no duplicated DDL here.
    const coinCollapseMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '008_create_coin_collapse_schedule.sql'),
      'utf8'
    );
    await db.query(coinCollapseMigration);

    console.log('📦 Applying round-state migration (db/migrations/009_create_apocalypse_round_state.sql)...');
    // Core 4 round-state DDL sourced from the production migration only.
    const roundStateMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '009_create_apocalypse_round_state.sql'),
      'utf8'
    );
    await db.query(roundStateMigration);

    console.log('📦 Applying bot migration (db/migrations/010_create_apocalypse_bots.sql)...');
    // Core 5 bot DDL sourced from the production migration only.
    const botMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '010_create_apocalypse_bots.sql'),
      'utf8'
    );
    await db.query(botMigration);

    console.log('📦 Applying settlement/results migration (db/migrations/011_create_apocalypse_results.sql)...');
    // Core 6 settlement/results DDL sourced from the production migration only.
    const resultsMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '011_create_apocalypse_results.sql'),
      'utf8'
    );
    await db.query(resultsMigration);

    console.log('📦 Applying fractional-quantity migration (db/migrations/012_fractional_round_quantities.sql)...');
    // Fractional round-quantity (DECIMAL(18,8)) DDL sourced from the
    // production migration only.
    const fractionalQuantityMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '012_fractional_round_quantities.sql'),
      'utf8'
    );
    await db.query(fractionalQuantityMigration);

    console.log('📦 Applying legacy-coin retirement migration (db/migrations/014_retire_legacy_coins.sql)...');
    // coins.retired DDL sourced from the production migration only. The
    // data part (retiring ids 11-13) no-ops here: the coins table is still
    // empty at this point and fresh seeds insert only the canonical 10.
    const retireLegacyMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '014_retire_legacy_coins.sql'),
      'utf8'
    );
    await db.query(retireLegacyMigration);

    console.log('📦 Applying profitable-leaderboard migration (db/migrations/015_leaderboard_eligible.sql)...');
    // Issue #19 leaderboard_eligible generated column, sourced from the
    // production migration only.
    const leaderboardEligibleMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '015_leaderboard_eligible.sql'),
      'utf8'
    );
    await db.query(leaderboardEligibleMigration);

    console.log('📦 Applying passive-economy migration (db/migrations/016_create_apocalypse_economy.sql)...');
    // Issue #18 cash-event ledger / economy tick claims / deterministic
    // event schedule DDL sourced from the production migration only.
    const economyMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '016_create_apocalypse_economy.sql'),
      'utf8'
    );
    await db.query(economyMigration);

    console.log('📦 Applying V2 price-precision migration (db/migrations/017_v2_price_precision.sql)...');
    // V2-1 price-precision widen (2dp -> 4dp on price/value columns),
    // sourced from the production migration only.
    const pricePrecisionMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '017_v2_price_precision.sql'),
      'utf8'
    );
    await db.query(pricePrecisionMigration);

    console.log('📦 Applying V2 Power/cost-basis migration (db/migrations/018_v2_power_and_cost_basis.sql)...');
    // V2-2 participant Power columns + holdings cost basis (with the
    // deterministic ledger backfill), sourced from the production migration
    // only.
    const powerCostBasisMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '018_v2_power_and_cost_basis.sql'),
      'utf8'
    );
    await db.query(powerCostBasisMigration);

    console.log('📦 Applying price-history provenance migration (db/migrations/019_price_history_cycle_provenance.sql)...');
    // Apocalypse Monitor foundation: nullable price_history.cycle_id FK +
    // source provenance tag + (cycle_id, coin_id, created_at) index,
    // sourced from the production migration only.
    const priceHistoryProvenanceMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '019_price_history_cycle_provenance.sql'),
      'utf8'
    );
    await db.query(priceHistoryProvenanceMigration);

    console.log('📦 Applying coin-events/market-phases migration (db/migrations/020_create_coin_events_and_market_phases.sql)...');
    // Wave 1 (SIM-03/04/05) cycle-scoped coin-event schedule and
    // market-phase chain DDL, sourced from the production migration only.
    const coinEventsPhasesMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '020_create_coin_events_and_market_phases.sql'),
      'utf8'
    );
    await db.query(coinEventsPhasesMigration);

    console.log('📦 Applying market-state migration (db/migrations/021_create_market_state.sql)...');
    // Wave 2 (SIM-06/07) durable per-cycle market state (index, monotonic
    // peak, drawdown, momentum, hidden lifecycle state, generated plateau
    // target) DDL, sourced from the production migration only.
    const marketStateMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '021_create_market_state.sql'),
      'utf8'
    );
    await db.query(marketStateMigration);

    console.log('📦 Applying dynamic-collapse migration (db/migrations/022_create_dynamic_collapse.sql)...');
    // Wave 4 (SIM-13/14) durable dynamic-collapse death record DDL, sourced
    // from the production migration only.
    const dynamicCollapseMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '022_create_dynamic_collapse.sql'),
      'utf8'
    );
    await db.query(dynamicCollapseMigration);

    console.log('📦 Applying pricing-checkpoint migration (db/migrations/023_create_market_price_checkpoints.sql)...');
    // Persistent-market Stage 1 durable per-coin pricing-checkpoint DDL,
    // sourced from the production migration only.
    const pricingCheckpointMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '023_create_market_price_checkpoints.sql'),
      'utf8'
    );
    await db.query(pricingCheckpointMigration);

    console.log('📦 Applying persistent-world migration (db/migrations/024_create_persistent_world.sql)...');
    // Persistent-market Stage 2 world identity + per-coin market state DDL,
    // sourced from the production migration only.
    const persistentWorldMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '024_create_persistent_world.sql'),
      'utf8'
    );
    await db.query(persistentWorldMigration);

    console.log('📦 Applying market-director migration (db/migrations/025_create_market_director_state.sql)...');
    // Persistent-market Stage 3 world-level Market Director state DDL,
    // sourced from the production migration only.
    const marketDirectorMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '025_create_market_director_state.sql'),
      'utf8'
    );
    await db.query(marketDirectorMigration);

    console.log('📦 Applying persistent-economy migration (db/migrations/026_create_persistent_economy.sql)...');
    // Persistent-market Stage 5 economy DDL (accounts/holdings/ledger),
    // sourced from the production migration only.
    const persistentEconomyMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '026_create_persistent_economy.sql'),
      'utf8'
    );
    await db.query(persistentEconomyMigration);

    console.log('📦 Applying persistent-bot-debt migration (db/migrations/027_create_persistent_bot_debt.sql)...');
    // Persistent-market Stage 8 bot debt DDL (accounts.debt + loans ledger),
    // sourced from the production migration only.
    const persistentBotDebtMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '027_create_persistent_bot_debt.sql'),
      'utf8'
    );
    await db.query(persistentBotDebtMigration);

    console.log('📦 Applying persistent-bot-ticks migration (db/migrations/028_create_persistent_bot_ticks.sql)...');
    // Persistent-market Stage 8 bot tick identity DDL, sourced from the
    // production migration only.
    const persistentBotTicksMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '028_create_persistent_bot_ticks.sql'),
      'utf8'
    );
    await db.query(persistentBotTicksMigration);

    console.log('📦 Applying persistent coin-events migration (db/migrations/029_create_persistent_coin_events.sql)...');
    // Director Coin Events Wave 1 persistent coin-event authority + Director
    // control state DDL, sourced from the production migration only.
    const persistentCoinEventsMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '029_create_persistent_coin_events.sql'),
      'utf8'
    );
    await db.query(persistentCoinEventsMigration);

    console.log('📦 Applying Director refractory migration (db/migrations/030_director_control_refractory.sql)...');
    // Director Coin Events Wave 2 (PR #36 correction): the nullable
    // last_intervention_ended_at refractory tracker on
    // director_control_state, sourced from the production migration only.
    const directorRefractoryMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '030_director_control_refractory.sql'),
      'utf8'
    );
    await db.query(directorRefractoryMigration);

    console.log('📦 Applying Director refractory-origin migration (db/migrations/031_director_control_last_intervention_mode.sql)...');
    // Director Coin Events Wave 2 (PR #36 wave-2 correction): the nullable
    // last_intervention_mode refractory-origin tracker on
    // director_control_state, sourced from the production migration only.
    const directorInterventionModeMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '031_director_control_last_intervention_mode.sql'),
      'utf8'
    );
    await db.query(directorInterventionModeMigration);

    console.log('📦 Applying Director decision-history migration (db/migrations/032_create_director_decision_history.sql)...');
    // Director Coin Events Wave 4: the append-only Director decision
    // history DDL (with the one-row-per-existing-control-row seed),
    // sourced from the production migration only.
    const directorDecisionHistoryMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '032_create_director_decision_history.sql'),
      'utf8'
    );
    await db.query(directorDecisionHistoryMigration);

    console.log('📦 Applying persistent-bot-heartbeat migration (db/migrations/033_create_persistent_bot_heartbeat.sql)...');
    // Issue #56: the durable cross-process bot worker heartbeat DDL,
    // sourced from the production migration only.
    const persistentBotHeartbeatMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '033_create_persistent_bot_heartbeat.sql'),
      'utf8'
    );
    await db.query(persistentBotHeartbeatMigration);

    console.log('📦 Applying admin control migration (db/migrations/034_create_admin_control.sql)...');
    const adminControlMigration = require('fs').readFileSync(
      require('path').join(__dirname, 'migrations', '034_create_admin_control.sql'),
      'utf8'
    );
    await db.query(adminControlMigration);

    console.log('📦 Inserting coins data...');
    // Insert coins data
    const coinsData = require(process.env.NODE_ENV === 'test' 
      ? './test_data/coins.json'
      : './development_data/coins.json');

    const coinValues = coinsData.map(coin => {
      const currentPrice = CurrencyFormatter.convertToNumber(coin.current_price);
      const marketCap = CurrencyFormatter.convertToNumber(coin.market_cap);
      const priceChange = coin.price_change_24h ? CurrencyFormatter.convertToNumber(coin.price_change_24h) : null;

      return [
        coin.name,
        coin.symbol,
        currentPrice,
        marketCap,
        coin.circulating_supply,
        priceChange,
        coin.founder,
        // Core 3: seed the durable restoration baseline with the initial
        // price (mirrors the migration 008 backfill for existing rows).
        currentPrice
      ];
    });

    const insertedCoins = await db.query(
      format(
        'INSERT INTO coins (name, symbol, current_price, market_cap, circulating_supply, price_change_24h, founder, cycle_baseline_price) VALUES %L RETURNING *',
        coinValues
      )
    );

    console.log('📦 Updating prices randomly in development mode...');
    // Only update prices randomly in development mode
    if (isDev) {
      for (const coin of insertedCoins.rows) {
        const newPrice = (Math.random() * (50 - 20) + 20).toFixed(2);
        await db.query(
          'UPDATE coins SET current_price = $1 WHERE coin_id = $2 RETURNING name, current_price',
          [newPrice, coin.coin_id]
        ).then(result => {
          const updatedCoin = result.rows[0];
          console.log(`${updatedCoin.name}: £${updatedCoin.current_price}`);
        });
      }
    }

    console.log('📦 Inserting coin statistics...');
    // Insert coin statistics
    for (const coin of insertedCoins.rows) {
      const currentPrice = parseFloat(coin.current_price);
      const allTimeHigh = (currentPrice * (1 + Math.random())).toFixed(2); // ATH is higher than current price
      const allTimeLow = (currentPrice * (0.5 + Math.random() * 0.3)).toFixed(2); // ATL is lower than current price
      const allTimeHighDate = new Date(Date.now() - Math.random() * 365 * 24 * 60 * 60 * 1000); // Random date within last year
      const allTimeLowDate = new Date(Date.now() - Math.random() * 365 * 24 * 60 * 60 * 1000); // Random date within last year

      await db.query(`
        INSERT INTO coin_statistics 
        (coin_id, all_time_high, all_time_high_date, all_time_low, all_time_low_date)
        VALUES ($1, $2, $3, $4, $5)
      `, [coin.coin_id, allTimeHigh, allTimeHighDate, allTimeLow, allTimeLowDate]);
      
      if (isDev) {
        console.log(`${coin.name} - ATH: £${allTimeHigh}, ATL: £${allTimeLow}`);
      }
    }

    console.log('📦 Inserting users data...');
    // Insert users data
    const usersData = require(process.env.NODE_ENV === 'test'
      ? './test_data/users.json'
      : './development_data/users.json').users;
    const userValues = usersData.map(user => [
      user.username,
      user.email,
      user.password_hash,
      user.funds || 1000.00
    ]);

    await db.query(
      format(
        'INSERT INTO users (username, email, password_hash, funds) VALUES %L RETURNING *',
        userValues
      )
    );

    if (shouldEnd) {
      await db.end();
    }

    console.log('✅ Seeding completed successfully!');
    if (isDev) {
      console.log('🔨 Running in development mode');
    }
  } catch (err) {
    console.error('❌ Error during seeding:', err);
    throw err;
  }
};

if (require.main === module) {
  // Only run seed() if this file is run directly
  seed(true).catch(err => {
    console.error('❌ Failed to seed database:', err);
    process.exit(1);
  });
}

module.exports = seed;
