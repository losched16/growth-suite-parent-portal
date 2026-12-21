// In-portal bell notification sent right after a family submits a form whose confirmation message
// carries the school's tuition-payment (FACTS) setup instructions — so the "next step" is waiting
// in the bell/inbox as well as on the thanks page and the Home card. One per submission; never
// blocks or fails the submit.

import { query } from '@/lib/db';

export async function notifyFactsNextStep(opts: {
  schoolId: string;
  familyId: string;
  formName: string;
  confirmationMessage: string | null;
  homeUrl: string;
}): Promise<void> {
  try {
    if (!opts.confirmationMessage || !/facts/i.test(opts.confirmationMessage)) return;

    const title = 'Next step: set up your tuition payments';
    // Don't stack duplicates if a family submits several times in a short window.
    const { rows: dup } = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
         FROM portal_notifications n
         JOIN portal_notification_recipients r ON r.notification_id = n.id
        WHERE n.school_id = $1 AND n.title = $2 AND r.family_id = $3
          AND n.created_at > now() - interval '10 minutes'`,
      [opts.schoolId, title, opts.familyId],
    );
    if (Number(dup[0]?.n ?? 0) > 0) return;

    const { rows: parents } = await query<{ id: string }>(
      `SELECT id FROM parents WHERE family_id = $1 AND school_id = $2 AND status = 'active'`,
      [opts.familyId, opts.schoolId],
    );
    if (parents.length === 0) return;

    const { rows } = await query<{ id: string }>(
      `INSERT INTO portal_notifications
         (school_id, title, body, link_url, link_label, pinned, audience, audience_label, recipient_count, created_by_email)
       VALUES ($1, $2, $3, $4, 'See the steps', false, $5::jsonb, 'After enrollment agreement', $6, 'system@growthsuite.local')
       RETURNING id`,
      [
        opts.schoolId,
        title,
        `Thank you for submitting "${opts.formName}". To finish enrolling, please set up your tuition payments through FACTS. The steps and your child's Student ID are on your Home page.`,
        opts.homeUrl,
        JSON.stringify({ match: 'any', conditions: [{ field: 'family', values: [opts.familyId] }] }),
        parents.length,
      ],
    );
    await query(
      `INSERT INTO portal_notification_recipients (notification_id, school_id, parent_id, family_id)
       SELECT $1, $2, pid, $4 FROM unnest($3::uuid[]) AS t(pid)
       ON CONFLICT (notification_id, parent_id) DO NOTHING`,
      [rows[0].id, opts.schoolId, parents.map((p) => p.id), opts.familyId],
    );
  } catch (e) {
    console.error('[facts-notification] failed:', e instanceof Error ? e.message : String(e));
  }
}
