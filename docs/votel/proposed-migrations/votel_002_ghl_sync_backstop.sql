-- PROPOSED (NOT APPLIED ANYWHERE). Optional database-level backstop for the application guard in
-- growth-suite-dashboards lib/votel/school-guard.ts. Separate from votel_001 on purpose:
-- votel_001 is purely additive new tables; THIS file attaches two READ-ONLY CHECK triggers, one of them to the
-- legacy `schools` table. Neither trigger writes, updates or deletes any row. Reversible via votel_002_rollback.sql.
--
-- Rule: a school configured for Votel (row in votel_school_accounts) must have schools.sync_mode = 'off'
--   (1) a school cannot be configured for Votel while its GHL sync is on, and
--   (2) GHL sync cannot be switched on again while the school is configured for Votel.
-- This stops manual scripts and operators from re-enabling the destructive GHL roster rebuild for a migrated school.
-- Requires schools.sync_mode (dashboards migration 054).

CREATE OR REPLACE FUNCTION votel_require_ghl_sync_off() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM schools WHERE id = NEW.school_id AND sync_mode IS DISTINCT FROM 'off') THEN
    RAISE EXCEPTION 'school % must have schools.sync_mode = off before it can be configured for Votel', NEW.school_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION votel_block_ghl_sync_reenable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM votel_school_accounts WHERE school_id = NEW.id) THEN
    RAISE EXCEPTION 'school % is configured for Votel: GHL sync (schools.sync_mode) must stay off', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS votel_school_accounts_require_sync_off ON votel_school_accounts;
CREATE TRIGGER votel_school_accounts_require_sync_off
  BEFORE INSERT OR UPDATE OF school_id ON votel_school_accounts
  FOR EACH ROW EXECUTE FUNCTION votel_require_ghl_sync_off();

DROP TRIGGER IF EXISTS votel_schools_block_sync_reenable ON schools;
CREATE TRIGGER votel_schools_block_sync_reenable
  BEFORE UPDATE OF sync_mode ON schools
  FOR EACH ROW WHEN (NEW.sync_mode IS DISTINCT FROM 'off')
  EXECUTE FUNCTION votel_block_ghl_sync_reenable();
