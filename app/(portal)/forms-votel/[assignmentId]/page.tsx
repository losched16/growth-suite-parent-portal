// /forms-votel/[assignmentId] — Votel form proof of concept.
// Renders an APPROVED, imported Votel form through the existing FormRenderer,
// prefilled live from the parent's authorized Votel contact. Off unless
// VOTEL_PORTAL_POC=true and not production.

import { randomUUID } from 'node:crypto';
import { notFound, redirect } from 'next/navigation';
import { readSessionFresh } from '@/lib/identity';
import type { FormDefinition } from '@/lib/forms/types';
import { authorizeVotelRequest, VotelAuthzError } from '@/lib/votel/authz';
import { loadVotelPrefill } from '@/lib/votel/prefill';
import { pgMappingRepo } from '@/lib/votel/pg-repo';
import { createServerVotelClient, votelPortalEnabled } from '@/lib/votel/server';
import { FormRenderer } from '../../forms-v2/[slug]/FormRenderer';

export const dynamic = 'force-dynamic';
type Params = Promise<{ assignmentId: string }>;

export default async function VotelFormPage({ params }: { params: Params }) {
  if (!votelPortalEnabled()) notFound();
  const claims = await readSessionFresh();
  if (!claims) redirect('/login');
  const { assignmentId } = await params;

  let ctx;
  try { ctx = await authorizeVotelRequest(claims, { assignmentId }, pgMappingRepo); }
  catch (e) { if (e instanceof VotelAuthzError) notFound(); throw e; }

  let contactFields: Record<string, string> = {};
  let prefillWarning: string | null = null;
  try { contactFields = await loadVotelPrefill(ctx, createServerVotelClient()); }
  catch { prefillWarning = 'We could not load your saved information right now. You can still fill the form in.'; }

  const definition: FormDefinition = {
    id: ctx.assignment.id, slug: 'votel', display_name: ctx.form.name ?? 'Family information update', description: null, category: null,
    per_student: false, required_for: null, field_schema: ctx.blocks, fee_amount: null,
    one_submission_per_year: false, resubmission_allowed: true, needs_review: false, payment_config: null,
    allow_addendum: false, allow_multiple_submissions: true,
  };

  return (
    <div className="mx-auto max-w-2xl p-4">
      {prefillWarning && <p role="status" className="mb-3 rounded bg-amber-50 p-3 text-sm text-amber-900">{prefillWarning}</p>}
      <FormRenderer
        definition={definition}
        students={[]}
        parent={{ first_name: '', last_name: '', email: null, phone: null }}
        contactFields={contactFields}
        currentParentId={claims.parent_id}
        healthByStudentId={{}}
        existingByStudentId={{}}
        familyExisting={[]}
        flagsByStudentId={{}}
        familyFlags={[]}
        familyEmergencyContact={null}
        submitUrl="/api/votel-forms/submit"
        keepLocks
        extraFields={{
          form_assignment_id: ctx.assignment.id,
          // What this parent is being shown (node id -> value): lets the server tell 'cleared' from 'untouched' and detect stale forms.
          votel_base: JSON.stringify(Object.fromEntries(Object.entries(ctx.mappings).map(([nodeId, cf]) => [nodeId, contactFields[cf] ?? '']))),
          idempotency_key: randomUUID().replace(/-/g, ''),   // per render: retries of THIS page are deduped server-side
          ...(ctx.student ? { student_id: ctx.student.id } : {}),
        }}
      />
    </div>
  );
}
