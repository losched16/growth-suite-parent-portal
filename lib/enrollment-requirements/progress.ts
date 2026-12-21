// Progress summary for display. Pure. Optional requirements are shown but never block or count toward "required done".
import { SATISFIED_STATES, type RequirementAssignment } from './types.ts';

export interface AssignmentView { assignment: RequirementAssignment; satisfied: boolean; overdue: boolean; blockedBy: string[] }
export interface Progress {
  requiredTotal: number; requiredSatisfied: number; requiredOutstanding: number; percent: number;
  completed: number; waived: number; inReview: number; correctionsRequired: number; overdue: number; optionalOutstanding: number;
  allRequiredSatisfied: boolean;
}

export function viewAssignments(list: readonly RequirementAssignment[], now: Date): AssignmentView[] {
  const byKey = new Map(list.map((a) => [a.requirementKey, a]));
  const sat = (a: RequirementAssignment | undefined) => !!a && SATISFIED_STATES.includes(a.state);
  return list.map((a) => ({
    assignment: a,
    satisfied: sat(a),
    overdue: !sat(a) && !!a.dueDate && Date.parse(`${a.dueDate}T23:59:59Z`) < now.getTime(),
    // a dependency that is not ASSIGNED to this enrollment cannot block (it was excluded/not applicable)
    blockedBy: a.template.dependsOn.filter((d) => byKey.has(d) && !sat(byKey.get(d))),
  }));
}

export function summarize(views: readonly AssignmentView[]): Progress {
  const req = views.filter((v) => v.assignment.template.required);
  const reqSat = req.filter((v) => v.satisfied).length;
  const count = (s: string) => views.filter((v) => v.assignment.state === s).length;
  return {
    requiredTotal: req.length, requiredSatisfied: reqSat, requiredOutstanding: req.length - reqSat,
    percent: req.length === 0 ? 100 : Math.round((reqSat / req.length) * 100),
    completed: count('completed'), waived: count('waived'),
    inReview: count('submitted') + count('under_review'), correctionsRequired: count('corrections_required'),
    overdue: views.filter((v) => v.overdue).length,
    optionalOutstanding: views.filter((v) => !v.assignment.template.required && !v.satisfied).length,
    allRequiredSatisfied: req.length > 0 && reqSat === req.length,
  };
}

export interface ConfirmationEligibility { eligible: boolean; outstandingRequired: string[]; inReview: string[]; correctionsRequired: string[] }
/**
 * READ-ONLY eligibility signal for a staff member to confirm an enrollment. It never confirms anything and never changes a native
 * Enrollment or Student status: that stays a deliberate staff action in Growth Suite. Eligible only when EVERY required requirement
 * is satisfied (completed by an approved/verified route, or waived with a recorded reason); an upload, a rejected file, a
 * quarantined file or an unverified external claim never counts.
 */
export function confirmationEligibility(views: readonly AssignmentView[]): ConfirmationEligibility {
  const req = views.filter((v) => v.assignment.template.required);
  const open = req.filter((v) => !v.satisfied);
  return {
    eligible: req.length > 0 && open.length === 0,
    outstandingRequired: open.map((v) => v.assignment.requirementKey),
    inReview: open.filter((v) => ['submitted', 'under_review'].includes(v.assignment.state)).map((v) => v.assignment.requirementKey),
    correctionsRequired: open.filter((v) => v.assignment.state === 'corrections_required').map((v) => v.assignment.requirementKey),
  };
}
