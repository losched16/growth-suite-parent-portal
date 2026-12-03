// /forms-votel — the parent's list of Votel-backed forms assigned to their family (PROOF OF CONCEPT).
// Off unless VOTEL_PORTAL_POC=true and not production. Historical forms stay at /forms-v2 and /forms, untouched.

import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { readSessionFresh } from '@/lib/identity';
import { listParentAssignments, type ParentFormStatus } from '@/lib/votel/pg-repo';
import { votelPortalEnabled } from '@/lib/votel/server';

export const dynamic = 'force-dynamic';

const LABEL: Record<ParentFormStatus, { text: string; cls: string }> = {
  todo: { text: 'To do', cls: 'bg-amber-100 text-amber-900' },
  completed: { text: 'Completed', cls: 'bg-emerald-100 text-emerald-900' },
  processing: { text: 'Received — the school is processing it', cls: 'bg-sky-100 text-sky-900' },
  needs_attention: { text: 'Received — the school will follow up', cls: 'bg-rose-100 text-rose-900' },
};

export default async function VotelFormsList() {
  if (!votelPortalEnabled()) notFound();
  const claims = await readSessionFresh();
  if (!claims) redirect('/login');
  const rows = await listParentAssignments(claims);
  return (
    <div className="mx-auto max-w-2xl p-4">
      <h1 className="mb-1 text-xl font-semibold">Forms from your school</h1>
      <p className="mb-4 text-sm text-gray-600">Forms you have not finished are listed first. Earlier forms are still under <Link className="underline" href="/forms-v2">Forms</Link> and <Link className="underline" href="/forms">Documents</Link>.</p>
      {rows.length === 0 ? <p data-testid="no-forms" className="rounded border p-4 text-sm text-gray-600">Nothing is assigned to you right now.</p> : (
        <ul className="space-y-2" data-testid="votel-form-list">
          {rows.map((r) => (
            <li key={r.assignmentId} className="rounded border p-3" data-testid="votel-form-row">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="font-medium">{r.formName}{r.studentName ? ` — ${r.studentName}` : ''}</div>
                  <div className="text-xs text-gray-500">{r.academicYear}{r.dueDate ? ` · due ${r.dueDate}` : ''}</div>
                </div>
                <span className={`rounded px-2 py-1 text-xs ${LABEL[r.status].cls}`} data-testid="status">{LABEL[r.status].text}</span>
              </div>
              <Link className="mt-2 inline-block text-sm underline" href={`/forms-votel/${r.assignmentId}`}>{r.status === 'todo' ? 'Open form' : 'Open again'}</Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
