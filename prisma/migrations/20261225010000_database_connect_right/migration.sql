-- Postgres lets every login of a server connect to every database. Where the
-- runtime role "memoria_app" exists (a server shared with other apps), only
-- the owner and that role may connect to this one. Without the role
-- (development, the small self-host set-up) nothing changes. Safe to run
-- twice; `pnpm db:grant-runtime-role` runs it as well.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memoria_app') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO memoria_app', current_database());
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', current_database());
  END IF;
END
$$;
