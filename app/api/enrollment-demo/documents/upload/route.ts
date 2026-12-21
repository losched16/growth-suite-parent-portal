// SYNTHETIC demo upload endpoint. 404 unless the fixture guard allows the demo (never in production). Identity comes ONLY from the
// signed demo cookie; the student/enrollment/requirement ids in the form are claims that the action re-authorizes server-side. The
// signed single-use upload token (bound to guardian + requirement) doubles as CSRF protection. Size is checked from the
// Content-Length header BEFORE the body is buffered, and again on the real bytes; content validation happens in the action.
import { NextResponse, type NextRequest } from 'next/server';
import { demoGuardian, docDeps } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE } from '@/lib/enrollment-demo/session';
import { uploadDocument } from '@/lib/enrollment-documents/actions';
import { HARD_MAX_BYTES } from '@/lib/enrollment-documents/file-validate';

export const dynamic = 'force-dynamic';
const back = (request: NextRequest, studentKey: string, assignmentId: string, q: Record<string, string>) => {
  const u = new URL(`/enrollment-demo/children/${encodeURIComponent(studentKey)}/requirements/${encodeURIComponent(assignmentId)}`, request.url);
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return NextResponse.redirect(u, 303);
};
const MESSAGE: Record<string, string> = {
  too_large: 'That file is too large.', empty: 'That file is empty.', type_not_allowed: 'That file type isn’t accepted for this item.', content_unrecognized: 'We couldn’t recognise that file as a valid PDF, PNG or JPEG.',
  content_mismatch: 'The file’s contents don’t match its type.', corrupt: 'That file appears to be damaged.', active_content: 'Files that contain scripts or embedded programs can’t be accepted.', bad_name: 'Please rename the file and try again.',
};

export async function POST(request: NextRequest) {
  const g = demoGuardian(request.cookies.get(DEMO_COOKIE)?.value);
  if (!g) return new NextResponse('not found', { status: 404 });
  const len = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isFinite(len) || len <= 0 || len > HARD_MAX_BYTES + 64 * 1024) return new NextResponse('payload too large', { status: 413 });
  let fd: FormData; try { fd = await request.formData(); } catch { return new NextResponse('bad request', { status: 400 }); }
  const studentKey = String(fd.get('studentKey') ?? ''), assignmentId = String(fd.get('assignmentId') ?? ''), token = fd.get('uploadToken');
  const file = fd.get('file');
  if (!studentKey || !assignmentId || !(file instanceof File)) return new NextResponse('bad request', { status: 400 });
  const bytes = Buffer.from(await file.arrayBuffer());
  const r = await uploadDocument(await docDeps(), { schoolId: g.schoolId, parentId: g.parentId }, studentKey, null, assignmentId, token, { name: file.name, declaredMime: file.type, bytes });
  if (r.ok) return back(request, studentKey, assignmentId, { uploaded: '1' });
  if (r.error === 'not_found') return new NextResponse('not found', { status: 404 });                    // uniform for unauthorized / forged / cross-school
  if (r.error === 'file_rejected') return back(request, studentKey, assignmentId, { err: MESSAGE[r.reject ?? ''] ?? 'That file can’t be accepted.' });
  if (r.error === 'file_quarantined') return back(request, studentKey, assignmentId, { err: 'That file was blocked by a security check and was not accepted.' });
  if (r.error === 'duplicate_document') return back(request, studentKey, assignmentId, { err: 'That exact file was already uploaded for this item.' });
  if (r.error === 'forbidden') return back(request, studentKey, assignmentId, { err: 'You have view-only access for this child, so you can’t upload.' });
  if (r.error === 'bad_token' || r.error === 'token_expired' || r.error === 'stale_form') return back(request, studentKey, assignmentId, { err: 'This page was out of date. Please try again.' });
  return back(request, studentKey, assignmentId, { err: 'We couldn’t accept that upload. Please try again.' });
}
