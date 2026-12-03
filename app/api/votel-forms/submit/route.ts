// POST /api/votel-forms/submit — Votel-backed form submission (PROOF OF CONCEPT).
//
// Disabled (404) unless VOTEL_PORTAL_POC=true and not production. Identity comes
// ONLY from the verified parent session; the body names an assignment and an
// idempotency key. Everything else in the body must be a field of the approved
// form — anything else (e.g. a contact_id) is rejected by submitVotelForm.

import { NextResponse } from 'next/server';
import { readSessionFresh } from '@/lib/identity';
import { createServerVotelClient, votelPortalEnabled } from '@/lib/votel/server';
import { pgMappingRepo, pgSubmissionRepo } from '@/lib/votel/pg-repo';
import { submitVotelForm, VotelSubmitError } from '@/lib/votel/submit';
import { VotelAuthzError } from '@/lib/votel/authz';
import type { UploadedFile } from '@/lib/votel/files';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const RESERVED = new Set(['form_assignment_id', 'idempotency_key', 'student_id', 'form_definition_id', 'votel_base']);

export async function POST(request: Request) {
  if (!votelPortalEnabled()) return new NextResponse('Not found', { status: 404 });
  const claims = await readSessionFresh();
  if (!claims) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });

  const fd = await request.formData();
  const answers: Record<string, unknown> = {};
  const files: Record<string, UploadedFile[]> = {};
  for (const k of new Set(fd.keys())) {
    if (RESERVED.has(k)) continue;
    const all = fd.getAll(k);
    if (all.some((v) => typeof v !== 'string')) {
      // Files: bytes are measured and type-sniffed server-side (lib/votel/files.ts); the declared type/size are not trusted.
      for (const v of all) if (typeof v !== 'string' && v.size > 0) files[k] = [...(files[k] ?? []), { name: v.name, type: v.type, bytes: new Uint8Array(await v.arrayBuffer()) }];
      continue;
    }
    if (k.endsWith('[]')) answers[k.slice(0, -2)] = all.map(String).join(',');
    else answers[k] = all[0] ?? '';
  }
  const str = (k: string) => { const v = fd.get(k); return typeof v === 'string' && v ? v : null; };
  const assignmentId = str('form_assignment_id');
  const idempotencyKey = str('idempotency_key');
  if (!assignmentId || !idempotencyKey) return NextResponse.json({ error: 'bad_request' }, { status: 400 });

  let base: Record<string, string> | undefined;
  const rawBase = str('votel_base');
  if (rawBase && rawBase.length <= 100_000) {
    try { const j = JSON.parse(rawBase); if (j && typeof j === 'object' && !Array.isArray(j)) base = Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === 'string')) as Record<string, string>; } catch { /* ignore: no base = legacy semantics */ }
  }

  try {
    const result = await submitVotelForm(
      { claims, assignmentId, studentId: str('student_id'), idempotencyKey, answers, files, base },
      { mapping: pgMappingRepo, subs: pgSubmissionRepo, votel: createServerVotelClient() },
    );
    return NextResponse.json({ ok: true, submission_id: result.submissionId, duplicate: !result.created, sync_status: result.syncStatus });
  } catch (e) {
    if (e instanceof VotelAuthzError) {
      const notFound = e.code === 'assignment_not_found' || e.code === 'assignment_not_open' || e.code === 'form_not_approved';
      return NextResponse.json({ error: notFound ? 'not_found' : 'forbidden' }, { status: notFound ? 404 : 403 });
    }
    if (e instanceof VotelSubmitError) {
      const detail = Object.entries(e.details).map(([k, v]) => `${k}: ${v}`);
      return NextResponse.json({ error: e.code, detail: detail.length ? detail : undefined }, { status: e.code === 'bad_idempotency_key' ? 400 : 422 });
    }
    console.error('[votel-forms/submit] unexpected', (e as Error).message);   // message only: no bodies, no keys
    return NextResponse.json({ error: 'server_error' }, { status: 500 });
  }
}
