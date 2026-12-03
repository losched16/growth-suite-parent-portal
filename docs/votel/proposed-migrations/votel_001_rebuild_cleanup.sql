-- PROPOSED. To be run INSIDE the GHL-sync rebuild transaction, after re-inserting surviving
-- families/parents/students and before COMMIT (same slot as the existing requireFks cleanup).
-- Removes Votel rows whose anchor genuinely left the CRM, so the deferred FKs pass at COMMIT.
-- Order matters: children first. $1 = school id.
DELETE FROM votel_submission_files f WHERE f.school_id = $1 AND f.uploaded_by_parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM parents p WHERE p.id = f.uploaded_by_parent_id);
DELETE FROM votel_submissions s WHERE s.school_id = $1 AND (
  NOT EXISTS (SELECT 1 FROM families f WHERE f.id = s.family_id) OR
  NOT EXISTS (SELECT 1 FROM parents  p WHERE p.id = s.parent_id) OR
  (s.student_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM students st WHERE st.id = s.student_id)));
DELETE FROM votel_form_assignments a WHERE a.school_id = $1 AND (
  (a.family_id  IS NOT NULL AND NOT EXISTS (SELECT 1 FROM families f  WHERE f.id  = a.family_id)) OR
  (a.student_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM students st WHERE st.id = a.student_id)));
DELETE FROM votel_student_slots v WHERE NOT EXISTS (SELECT 1 FROM students st WHERE st.id = v.student_id);
DELETE FROM votel_parent_contacts c WHERE NOT EXISTS (SELECT 1 FROM parents p WHERE p.id = c.parent_id);
