-- Rollback for votel_002_ghl_sync_backstop.sql. Removes only the two triggers and two functions it created.
BEGIN;
DROP TRIGGER IF EXISTS votel_schools_block_sync_reenable ON schools;
DROP TRIGGER IF EXISTS votel_school_accounts_require_sync_off ON votel_school_accounts;
DROP FUNCTION IF EXISTS votel_block_ghl_sync_reenable();
DROP FUNCTION IF EXISTS votel_require_ghl_sync_off();
COMMIT;
