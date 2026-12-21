import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { actionDeps, demoGuardian } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE } from '@/lib/enrollment-demo/session';
import { loadEnrollmentView } from '@/lib/enrollment-requirements/service';
import { openForm, saveDraft, startRequirement, submitRequirement } from '@/lib/enrollment-requirements/actions';
import { Badge, REVIEW_LABEL, ScanChip, fmtBytes } from '../../../../ui';
import { docDeps } from '@/lib/enrollment-demo/context';
import { openUpload } from '@/lib/enrollment-documents/actions';
import NativeFormClient, { type FormState, type UiBlock } from './form-client';

export const dynamic = 'force-dynamic';
const ERR: Record<string, string> = {
  forbidden: 'You have view-only access for this child, so you can’t submit this.', blocked: 'Another item must be finished first.', illegal_from_state: 'This item can’t be submitted right now (it may already be submitted or complete).',
  not_found: 'We couldn’t find that item.', conflict: 'This changed while you were working. Please reload and try again.', form_unavailable: 'This form isn’t available right now.', not_submittable_here: 'This item isn’t completed with a form.',
  form_changed: 'The school updated this form. Please reload to get the latest version.', stale_form: 'This item was updated in another tab. Please reload.', bad_token: 'This page expired. Please reload and try again.', token_expired: 'This page expired. Please reload and try again.',
  forged_field: 'Some information is set by the school and can’t be changed here.', unknown_field: 'The form contained an unexpected field. Please reload.',
};

const read = (fd: FormData) => {
  const raw: Record<string, string> = {}; const keys = new Set<string>(); fd.forEach((_, k) => keys.add(k));
  for (const k of keys) { if (k.startsWith('$') || k === 'formToken') continue; raw[k] = fd.getAll(k).filter((x) => typeof x === 'string').join(','); }   // identity is NEVER read from the page
  return { raw, token: fd.get('formToken') };
};

export default async function RequirementPage({ params, searchParams }: { params: Promise<{ studentKey: string; assignmentId: string }>; searchParams: Promise<{ err?: string; uploaded?: string }> }) {
  const { studentKey, assignmentId } = await params; const sp = await searchParams;
  const g = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value);
  if (!g) redirect('/enrollment-demo');
  const d = await actionDeps(); const ctx = { schoolId: g.schoolId, parentId: g.parentId };
  const view = await loadEnrollmentView({ port: d.port, repo: d.repo, now: d.now() }, ctx, studentKey);
  const v = view.status === 'ok' ? view.requirements.find((r) => r.assignment.id === assignmentId) : undefined;
  if (view.status !== 'ok' || !v) notFound();                                  // authorization happens BEFORE any markup streams => real 404
  if (v.assignment.template.kind === 'document_upload') {
    // Document requirement: the same checklist item, completed only by STAFF APPROVAL of an uploaded file (never by the upload itself).
    const u = await openUpload(await docDeps(), ctx, studentKey, null, assignmentId);
    if (!u.ok) notFound();
    const a = v.assignment; const exts = u.policy.allowed.map((t) => (t === 'jpeg' ? 'JPG' : t.toUpperCase())).join(', ');
    return (
      <section className="max-w-xl">
        <Link href={`/enrollment-demo/children/${studentKey}`} className="text-sm text-slate-500 underline">← {view.student.firstName}’s checklist</Link>
        <div className="mt-2 flex items-center justify-between gap-3"><h1 className="text-2xl font-semibold" data-testid="req-title">{a.template.title}</h1><Badge state={a.state} /></div>
        <p className="mt-1 text-xs text-slate-500" data-testid="form-meta">{view.student.firstName} {view.student.lastName} · {view.selected.academicYear} · document upload</p>
        {sp.err && <p role="alert" data-testid="upload-error" className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{sp.err}</p>}
        {sp.uploaded && <p role="status" data-testid="upload-ok" className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">Thanks — your file was received and is waiting for school review. It isn’t approved until a staff member reviews it.</p>}
        {u.correctionNote && <div data-testid="staff-note" className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"><b>Note from the school:</b> {u.correctionNote}</div>}
        {u.state === 'completed' && <p data-testid="done" className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">The school approved this document.</p>}
        {['submitted', 'under_review'].includes(u.state) && <p data-testid="awaiting" className="mt-4 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900">Your document is waiting for school review. You’ll see an update here.</p>}
        {u.versions.length > 0 && (
          <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm" data-testid="doc-versions">
            <h2 className="font-semibold">Your uploads</h2>
            <ul className="mt-2 divide-y text-sm">{[...u.versions].reverse().map((x) => (
              <li key={x.id} data-testid="doc-version" data-version={x.version} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div><div className="font-medium">v{x.version} · {x.displayName}{x.superseded ? <span className="ml-2 text-xs font-normal text-slate-500">replaced</span> : null}</div>
                  <div className="text-xs text-slate-500">{new Date(x.at).toLocaleString('en-US')} · {fmtBytes(x.sizeBytes)}</div></div>
                <div className="flex items-center gap-2"><ScanChip scan={x.scan} /><span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs" data-testid="doc-review">{REVIEW_LABEL[x.review] ?? x.review}</span>
                  {x.downloadable && <a href={`/api/enrollment-demo/documents/${x.id}`} data-testid="doc-view" className="text-xs text-indigo-700 underline">View</a>}</div>
              </li>))}</ul>
          </div>)}
        {u.canUpload
          ? <form method="post" action="/api/enrollment-demo/documents/upload" encType="multipart/form-data" data-testid="upload-form" className="mt-5 space-y-3 rounded-xl border bg-white p-5 shadow-sm">
              <h2 className="font-semibold">{u.versions.length ? 'Upload a replacement' : 'Upload a document'}</h2>
              <input type="hidden" name="studentKey" value={studentKey} /><input type="hidden" name="assignmentId" value={assignmentId} /><input type="hidden" name="uploadToken" value={u.token} />
              <input type="file" name="file" required accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" data-testid="upload-file" className="block w-full text-sm" />
              <p className="text-xs text-slate-500">Accepted: {exts} · up to {fmtBytes(u.policy.maxBytes)}. Files are stored privately and are only visible to you and school staff who review enrollment.{u.policy.sensitive ? ' This is a sensitive health document: only guardians with health access can view it.' : ''}</p>
              <button data-testid="upload-submit" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700">Upload</button>
            </form>
          : <p data-testid="no-upload" className="mt-5 rounded-lg bg-slate-100 px-3 py-2 text-sm">{u.state === 'completed' ? 'This item is complete.' : ['submitted', 'under_review'].includes(u.state) ? 'You can upload again if the school asks for a correction.' : 'You can’t upload for this item right now.'}</p>}
      </section>
    );
  }
  const o = await openForm(d, ctx, studentKey, null, assignmentId);
  if (!o.ok && (o.error === 'not_found')) notFound();
  const a = v.assignment;
  const canSubmit = !!(await d.port.getStudent(ctx, studentKey, 'submit_forms'));
  const subs = await d.repo.listSubmissions(g.schoolId, a.id);
  const last = subs.at(-1);
  const editable = canSubmit && o.ok && ['not_started', 'in_progress', 'corrections_required'].includes(a.state) && v.blockedBy.length === 0;

  async function submit(_prev: FormState, fd: FormData): Promise<FormState> {
    'use server';
    const g2 = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value); if (!g2) return { error: ERR.not_found };
    const { raw, token } = read(fd);
    const r = await submitRequirement(await actionDeps(), { schoolId: g2.schoolId, parentId: g2.parentId }, studentKey, null, assignmentId, token, raw);
    if (r.ok) redirect(`/enrollment-demo/children/${studentKey}?submitted=${encodeURIComponent(a.requirementKey)}`);
    if (r.error === 'invalid_submission_fields') return { error: 'Please fix the highlighted fields.', fieldErrors: r.fieldErrors, values: raw };
    return { error: ERR[r.error] ?? 'Something went wrong. Please try again.', fieldErrors: r.fieldErrors, values: raw };
  }
  async function save(_prev: FormState, fd: FormData): Promise<FormState> {
    'use server';
    const g2 = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value); if (!g2) return { error: ERR.not_found };
    const { raw } = read(fd);
    const r = await saveDraft(await actionDeps(), { schoolId: g2.schoolId, parentId: g2.parentId }, studentKey, null, assignmentId, raw);
    return r.ok ? { saved: true, values: raw } : { error: ERR[r.error] ?? 'Could not save.', values: raw };
  }
  async function start() { 'use server'; const g2 = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value); if (g2) await startRequirement(await actionDeps(), { schoolId: g2.schoolId, parentId: g2.parentId }, studentKey, null, assignmentId); redirect(`/enrollment-demo/children/${studentKey}/requirements/${assignmentId}`); }

  const blocks = (o.ok ? o.form.blocks : []) as unknown as UiBlock[];
  const labelOf = (k: string) => (blocks.find((b) => b.key === k)?.label) ?? k;
  return (
    <section className="max-w-xl">
      <Link href={`/enrollment-demo/children/${studentKey}`} className="text-sm text-slate-500 underline">← {view.student.firstName}’s checklist</Link>
      <div className="mt-2 flex items-center justify-between gap-3"><h1 className="text-2xl font-semibold" data-testid="req-title">{a.template.title}</h1><Badge state={a.state} /></div>
      <p className="mt-1 text-xs text-slate-500" data-testid="form-meta">{view.student.firstName} {view.student.lastName} · {view.selected.academicYear}{o.ok ? ` · form v${o.form.version}` : ''}{subs.length > 0 ? ` · attempt ${subs.length}` : ''}</p>
      {o.ok && o.correctionNote && <div data-testid="staff-note" className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"><b>Note from the school:</b> {o.correctionNote}</div>}
      {!canSubmit && <p data-testid="view-only" className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm">You have view-only access for this child.</p>}
      {v.blockedBy.length > 0 && <p className="mt-4 text-sm text-slate-600">Finish the earlier item first.</p>}
      {!o.ok && !['not_found'].includes(o.error) && <p data-testid="form-unavailable" className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm">{ERR[o.error] ?? 'This form isn’t available right now.'}</p>}
      {['submitted', 'under_review'].includes(a.state) && <p data-testid="awaiting" className="mt-4 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-900">Thanks — this was submitted{last ? ` on ${new Date(last.at).toLocaleDateString('en-US')}` : ''}{subs.length > 1 ? ` (resubmission, attempt ${subs.length})` : ''} and is waiting for school review. You’ll see an update here.</p>}
      {a.state === 'completed' && <p data-testid="done" className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">This item is complete.</p>}
      {a.state === 'not_started' && editable && <form action={start} className="mt-4"><button data-testid="mark-started" className="rounded-lg border px-3 py-1.5 text-sm">Mark as started</button></form>}
      {editable && o.ok && <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm">
        <NativeFormClient blocks={blocks} prefill={Object.fromEntries(Object.entries(o.prefill).map(([k, x]) => [k, { value: x.value, locked: x.locked }]))} values={o.values} token={o.token} submit={submit} save={save} attempt={o.attempt} defaults={o.form.defaults} rules={o.form.rules ? { rules: o.form.rules.rules, order: o.form.rules.order } : null} />
      </div>}
      {!editable && last && (
        <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm" data-testid="submission-view">
          <h2 className="font-semibold">Your submission{subs.length > 1 ? ` (attempt ${last.attempt})` : ''}</h2>
          <p className="text-xs text-slate-500">Submitted {new Date(last.at).toLocaleString('en-US')} · form v{last.formVersion}</p>
          <dl className="mt-3 space-y-2 text-sm">{Object.entries(last.answers).map(([k, val]) => <div key={k}><dt className="text-slate-500">{labelOf(k)}</dt><dd data-testid={`ans-${k}`}>{val}</dd></div>)}</dl>
          {a.template.kind === 'manual_acknowledgment' && a.state === 'completed' && <p data-testid="ack-evidence" className="mt-3 rounded bg-emerald-50 p-2 text-xs text-emerald-900">Acknowledgment recorded for handbook version {last.formVersion} (content fingerprint {last.contentHash.slice(0, 12)}…).</p>}
        </div>)}
    </section>
  );
}
