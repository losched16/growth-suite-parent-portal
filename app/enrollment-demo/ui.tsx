// Presentation helpers for the enrollment demo (server-safe, no state).
import type { RequirementKind, RequirementState } from '@/lib/enrollment-requirements/types';

export const STATE_LABEL: Record<RequirementState, string> = {
  not_started: 'Not started', in_progress: 'In progress', submitted: 'Submitted · awaiting review', under_review: 'Under review',
  corrections_required: 'Needs your attention', completed: 'Complete', waived: 'Waived by school', expired: 'Expired — contact the school',
};
const STATE_STYLE: Record<RequirementState, string> = {
  not_started: 'bg-slate-100 text-slate-700 ring-slate-200', in_progress: 'bg-sky-50 text-sky-800 ring-sky-200',
  submitted: 'bg-indigo-50 text-indigo-800 ring-indigo-200', under_review: 'bg-indigo-50 text-indigo-800 ring-indigo-200',
  corrections_required: 'bg-amber-50 text-amber-900 ring-amber-300', completed: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  waived: 'bg-teal-50 text-teal-800 ring-teal-200', expired: 'bg-rose-50 text-rose-800 ring-rose-200',
};
export const KIND_LABEL: Record<RequirementKind, string> = {
  native_form: 'Form', native_contract: 'Contract', document_upload: 'Document upload', payment: 'Payment',
  financial_aid_application: 'Financial aid', tuition_billing_setup: 'Tuition & billing', staff_verification: 'School verification', manual_acknowledgment: 'Acknowledgment',
};
export const HOW_COMPLETED: Record<string, string> = {
  auto_on_valid_submission: 'Complete as soon as you submit it',
  staff_review: 'Reviewed by school staff after you submit',
  verified_external_evidence: 'Confirmed automatically by the school’s billing / signing system',
  staff_manual: 'Completed by school staff',
};
export function Badge({ state }: { state: RequirementState }) {
  return <span data-testid="state-badge" data-state={state} className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${STATE_STYLE[state]}`}>{STATE_LABEL[state]}</span>;
}
export function Bar({ percent }: { percent: number }) {
  return (
    <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
      <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${percent}%` }} />
    </div>
  );
}
export const fmtDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// ---- S4 document labels (honest: "not malware-scanned" is never shown as scanned) ----
export const SCAN_LABEL: Record<string, string> = {
  pending: 'Security check pending', clean: 'Security check passed', infected: 'Blocked by security check', failed: 'Security check could not run', not_configured: 'Not malware-scanned (no scanner configured)',
};
export const SCAN_STYLE: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-700', clean: 'bg-emerald-50 text-emerald-800', infected: 'bg-rose-50 text-rose-800', failed: 'bg-amber-50 text-amber-900', not_configured: 'bg-amber-50 text-amber-900',
};
export const REVIEW_LABEL: Record<string, string> = {
  pending: 'Awaiting review', approved: 'Approved', correction_requested: 'Corrections requested', security_rejected: 'Rejected (security)',
};
export function ScanChip({ scan }: { scan: string }) { return <span data-testid="scan-chip" data-scan={scan} className={`rounded px-1.5 py-0.5 text-xs ${SCAN_STYLE[scan] ?? SCAN_STYLE.pending}`}>{SCAN_LABEL[scan] ?? scan}</span>; }
export const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
