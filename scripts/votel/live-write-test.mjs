#!/usr/bin/env node
/**
 * Votel LIVE WRITE TEST — prepared, NOT executed without explicit approval.
 *
 * Changes exactly ONE field on exactly ONE fictional contact:
 *     Sarah Johnson (8369e2c4-…)  ·  custom_student_1_allergies
 * then proves nothing else changed, then restores the original value.
 *
 * Default = DRY RUN (reads only; prints the exact requests it WOULD send).
 * To execute, BOTH are required:
 *     --execute
 *     VOTEL_LIVE_WRITE_APPROVED=8369e2c4-4f66-41c4-8f0f-98684d69815f   (the contact id, typed on purpose)
 * Additional hard stops: contact must carry the `sandbox-test` tag; any key other
 * than the one field is refused; the client allowlist is the single sandbox contact.
 *
 * Run:  NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/votel/live-write-test.mjs [--execute]
 * (In the Claude sandbox the egress proxy injects the key; elsewhere set VOTEL_API_KEY.)
 */
import { VotelClient } from '../../lib/votel/client.ts';
import { verify } from '../../lib/votel/sync.ts';

const SARAH = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
const FIELD = 'custom_student_1_allergies';
const execute = process.argv.includes('--execute');
const approved = process.env.VOTEL_LIVE_WRITE_APPROVED === SARAH;

const client = new VotelClient({
  apiKey: process.env.VOTEL_API_KEY || 'proxy-injected',      // placeholder is replaced by the sandbox proxy
  baseUrl: process.env.VOTEL_API_BASE,
  writesEnabled: execute && approved,
  writeAllowlist: new Set([SARAH]),
});

const stage = (m) => console.log(`\n== ${m}`);
const pre = await client.getLead(SARAH);
const tags = pre.tags ?? [];
if (!tags.includes('sandbox-test')) { console.error('REFUSING: contact is not tagged sandbox-test'); process.exit(2); }
const original = pre.custom_fields?.[FIELD] ?? '';
const probe = `LIVE-TEST ${new Date().toISOString()}`;

stage('plan');
console.log(JSON.stringify({ contact: SARAH, field: FIELD, original_length: original.length, write: { method: 'PATCH', path: `/leads/${SARAH}/view`, body: { custom_fields: { [FIELD]: probe } } }, restore: { [FIELD]: '<original value>' } }, null, 2));

if (!execute || !approved) {
  console.log('\nDRY RUN — nothing was written.' + (execute && !approved ? ' (--execute given but VOTEL_LIVE_WRITE_APPROVED does not match the contact id)' : ''));
  process.exit(0);
}

stage('write');
let writeErr = null;
try { console.log('HTTP', await client.writeLeadCustomFields(SARAH, { [FIELD]: probe })); } catch (e) { writeErr = e; console.log('write threw:', e.message); }
const post = await client.getLead(SARAH);
const v = verify(pre.custom_fields ?? {}, post.custom_fields ?? {}, { [FIELD]: probe });
console.log(JSON.stringify({ applied: v.applied, siblingsChanged: v.siblingsChanged, standardFieldsUnchanged: ['first_name', 'last_name', 'email', 'phone'].every((k) => pre[k] === post[k]) }));

stage('restore');
try { console.log('HTTP', await client.writeLeadCustomFields(SARAH, { [FIELD]: original })); } catch (e) { console.log('restore threw:', e.message); }
const end = await client.getLead(SARAH);
const restored = (end.custom_fields?.[FIELD] ?? '') === original;
console.log(JSON.stringify({ restored, allCustomFieldsEqualStart: JSON.stringify(end.custom_fields) === JSON.stringify(pre.custom_fields) }));
process.exit(writeErr || !v.applied || v.siblingsChanged.length || !restored ? 1 : 0);
