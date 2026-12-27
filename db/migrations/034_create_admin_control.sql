-- Admin panel: operator-owned runtime settings, the admin login credential,
-- an append-only audit trail and a reversible per-user disable flag.
--
-- Additive only: three NEW tables and one NEW nullable users column. With no
-- settings row the market engine behaves exactly as before this migration.
-- The whole file runs in one transaction via db/migrate.js.

CREATE TABLE IF NOT EXISTS public.admin_settings (
  id         INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Validated by game/adminSettings.js on every read and write.
  settings   JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One bcrypt hash, written only by scripts/set-admin-password.js. No row
-- means nobody can log in to the admin panel (fail closed).
CREATE TABLE IF NOT EXISTS public.admin_credentials (
  id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  password_hash TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.admin_audit_log (
  audit_id   BIGSERIAL PRIMARY KEY,
  action     VARCHAR(64) NOT NULL,
  details    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
