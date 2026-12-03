// R7: existing historical forms and parent credentials remain intact.
// Static guarantees about the PROPOSED migration and about the new module's blast radius.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..', '..');
const sql = readFileSync(join(root, 'docs/votel/proposed-migrations/votel_001_foundation.sql'), 'utf8');
const stmts = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').split(';').map((s) => s.trim()).filter(Boolean);

test('R7 migration is purely additive', () => {
  assert.ok(stmts.length > 5);
  for (const s of stmts) {
    const ok = /^CREATE TABLE IF NOT EXISTS /i.test(s) || /^CREATE (UNIQUE )?INDEX IF NOT EXISTS /i.test(s);
    assert.ok(ok, `non-additive statement: ${s.slice(0, 80)}`);
  }
  // (`ON DELETE CASCADE` on new tables' foreign keys is fine; destructive STATEMENTS are not.)
  assert.ok(!/\b(DROP\s|DELETE\s+FROM|TRUNCATE|UPDATE\s+\w+\s+SET|RENAME|ALTER\s+COLUMN|SET\s+NOT\s+NULL)/i.test(stmts.join(';')));
});

test('R7 migration touches no credential, session or historical-form structures', () => {
  const body = stmts.join(';');
  for (const forbidden of ['password', 'parent_sessions', 'parent_magic_link', 'portal_form_submissions', 'portal_form_definitions', 'school_forms', 'ghl_']) {
    assert.ok(!body.toLowerCase().includes(forbidden), `must not reference ${forbidden}`);
  }
  // No existing table is altered at all (the parent->contact link lives in its own table).
  assert.equal(stmts.filter((s) => /^ALTER TABLE/i.test(s)).length, 0);
  // Every FK into the rebuilt family-graph tables must survive the GHL sync's delete+reinsert.
  const fks = [...body.matchAll(/REFERENCES (families|parents|students)\(id\)([^,\n]*)/gi)];
  assert.ok(fks.length >= 6);
  for (const m of fks) assert.match(m[2], /DEFERRABLE INITIALLY DEFERRED/, `FK to ${m[1]} must be deferrable (rebuild-safe)`);
  assert.ok(!/REFERENCES (families|parents|students)\(id\)[^,\n]*ON DELETE/i.test(body), 'no cascade/set-null into rebuilt tables');
});

test('R7 the idempotency unique index exists', () => {
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_votel_submissions_idem/);
});

test('R7 votel modules import nothing from auth/password/GHL/db layers (blast radius is contained)', () => {
  const dir = join(root, 'lib/votel');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && x !== 'pg-repo.ts')) {
    const src = readFileSync(join(dir, f), 'utf8');
    for (const m of src.matchAll(/from\s+'([^']+)'/g)) {
      const spec = m[1];
      const ok = spec.startsWith('./') || spec === 'node:crypto' || spec === '../forms/types.ts';
      assert.ok(ok, `${f} imports ${spec}`);
    }
  }
});

test('R7 existing production submit path and renderer default are unchanged', () => {
  const r = readFileSync(join(root, 'app/(portal)/forms-v2/[slug]/FormRenderer.tsx'), 'utf8');
  assert.match(r, /props\.submitUrl \?\? '\/api\/portal-forms\/submit'|submitUrl \?\? '\/api\/portal-forms\/submit'/);
});

test('votel_002 (GHL sync backstop) is read-only CHECK triggers: no data writes, no ALTER, reversible', () => {
  const f = readFileSync(join(root, 'docs/votel/proposed-migrations/votel_002_ghl_sync_backstop.sql'), 'utf8');
  const code = f.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.ok(!/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE|DROP\s+TABLE|DROP\s+COLUMN)\b/i.test(code), 'no data/table modification');
  assert.equal((code.match(/CREATE TRIGGER/gi) ?? []).length, 2);
  const rb = readFileSync(join(root, 'docs/votel/proposed-migrations/votel_002_rollback.sql'), 'utf8');
  assert.equal((rb.match(/DROP TRIGGER IF EXISTS/gi) ?? []).length, 2);
  assert.equal((rb.match(/DROP FUNCTION IF EXISTS/gi) ?? []).length, 2);
});
