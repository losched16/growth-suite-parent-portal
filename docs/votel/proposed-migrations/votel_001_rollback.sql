-- PROPOSED rollback for votel_001_foundation.sql. Removes ONLY objects that migration created.
-- Safe because nothing in the existing schema references these objects (verified by the DB test:
-- row checksums of every pre-existing table are identical before migrate and after rollback).
-- DATA LOSS WARNING: drops all Votel submission/assignment/import records. Export first if needed.
BEGIN;
DROP TABLE IF EXISTS votel_submission_files;
DROP TABLE IF EXISTS votel_submissions;
DROP TABLE IF EXISTS votel_form_assignments;
DROP TABLE IF EXISTS votel_form_imports;
DROP TABLE IF EXISTS votel_forms;
DROP TABLE IF EXISTS votel_student_slots;
DROP TABLE IF EXISTS votel_school_accounts;
DROP TABLE IF EXISTS votel_parent_contacts;
COMMIT;
