--
-- PostgreSQL database dump
--


-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: attendance_events_block_modifications(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.attendance_events_block_modifications() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF current_setting('is_superuser') = 'on'
     OR current_setting('app.attendance_rebuild', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND (to_jsonb(OLD) - 'voided_at' - 'voided_by_admin_email')
       = (to_jsonb(NEW) - 'voided_at' - 'voided_by_admin_email') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'attendance_events is append-only — use a manual_override row instead';
END
$$;


--
-- Name: attendance_recompute_daily_row(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.attendance_recompute_daily_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  ev_date date;
  ev_student uuid;
  ev_school uuid;
  first_in timestamptz;
  last_in timestamptz;
  last_out timestamptz;
  curbside_today boolean;
  picked_by text;
BEGIN
  ev_student := COALESCE(NEW.student_id, OLD.student_id);
  ev_school  := COALESCE(NEW.school_id,  OLD.school_id);
  ev_date    := (COALESCE(NEW.performed_at, OLD.performed_at) AT TIME ZONE 'America/Phoenix')::date;

  SELECT
    MIN(performed_at) FILTER (WHERE event_type = 'check_in'),
    MAX(performed_at) FILTER (WHERE event_type = 'check_in'),
    MAX(performed_at) FILTER (WHERE event_type = 'check_out'),
    bool_or(curbside),
    (ARRAY_AGG(picked_up_by_name_snapshot ORDER BY performed_at DESC)
       FILTER (WHERE event_type = 'check_out' AND picked_up_by_name_snapshot IS NOT NULL))[1]
    INTO first_in, last_in, last_out, curbside_today, picked_by
  FROM attendance_events
  WHERE student_id = ev_student
    AND school_id  = ev_school
    AND voided_at IS NULL
    AND (performed_at AT TIME ZONE 'America/Phoenix')::date = ev_date;

  INSERT INTO daily_attendance (
    school_id, student_id, date,
    status, first_check_in_at, last_check_in_at, last_check_out_at,
    curbside_pickup, picked_up_by_name, updated_at
  ) VALUES (
    ev_school, ev_student, ev_date,
    CASE
      WHEN first_in IS NULL          THEN 'absent'
      WHEN last_out IS NULL          THEN 'present'
      WHEN last_out > last_in        THEN 'checked_out'
      ELSE                                'present'   -- back in after a mid-day checkout
    END,
    first_in, last_in, last_out,
    COALESCE(curbside_today, false), picked_by, now()
  )
  ON CONFLICT (school_id, student_id, date) DO UPDATE SET
    status            = EXCLUDED.status,
    first_check_in_at = EXCLUDED.first_check_in_at,
    last_check_in_at  = EXCLUDED.last_check_in_at,
    last_check_out_at = EXCLUDED.last_check_out_at,
    curbside_pickup   = EXCLUDED.curbside_pickup,
    picked_up_by_name = EXCLUDED.picked_up_by_name,
    -- A real event supersedes an office-set label (the "Sick" kid who
    -- shows up and checks in becomes present, label gone).
    custom_status        = NULL,
    custom_status_set_at = NULL,
    updated_at        = now();
  RETURN NULL;
END;
$$;


--
-- Name: fa_app_students_touch_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fa_app_students_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END
$$;


--
-- Name: fa_applications_touch_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fa_applications_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END
$$;


--
-- Name: pickup_persons_touch_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.pickup_persons_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END
$$;


--
-- Name: portal_form_defs_touch_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.portal_form_defs_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END
$$;


--
-- Name: school_branding_set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.school_branding_set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$;


--
-- Name: school_field_schemas_set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.school_field_schemas_set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;


--
-- Name: validate_enrollment_billing_shares(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.validate_enrollment_billing_shares() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_enrollment_id uuid;
  v_total_bp integer;
  v_family_id uuid;
  v_wrong_family_count integer;
BEGIN
  -- For DELETE: NEW is null; use OLD's enrollment_id.
  v_enrollment_id := COALESCE(NEW.enrollment_id, OLD.enrollment_id);

  -- If all shares for this enrollment have been deleted, that's fine —
  -- the enrollment reverts to joint billing.
  SELECT COALESCE(SUM(share_basis_points), 0) INTO v_total_bp
    FROM enrollment_billing_shares
   WHERE enrollment_id = v_enrollment_id;
  IF v_total_bp = 0 THEN
    -- Make sure the enrollment's is_split_billed flag is also off.
    UPDATE family_tuition_enrollments
       SET is_split_billed = false, updated_at = now()
     WHERE id = v_enrollment_id;
    RETURN NULL;
  END IF;

  -- Otherwise total must sum to 10000 (100%) exactly.
  IF v_total_bp <> 10000 THEN
    RAISE EXCEPTION 'enrollment_billing_shares for enrollment % must sum to 10000 basis points (100%%); got %', v_enrollment_id, v_total_bp;
  END IF;

  -- Cross-check: every share's parent must belong to the same family
  -- as the enrollment. Catches a paste-the-wrong-uuid mistake early.
  SELECT family_id INTO v_family_id
    FROM family_tuition_enrollments
   WHERE id = v_enrollment_id;
  SELECT count(*) INTO v_wrong_family_count
    FROM enrollment_billing_shares s
    JOIN parents p ON p.id = s.parent_id
   WHERE s.enrollment_id = v_enrollment_id
     AND p.family_id <> v_family_id;
  IF v_wrong_family_count > 0 THEN
    RAISE EXCEPTION 'enrollment_billing_shares for enrollment % references parents not in family %', v_enrollment_id, v_family_id;
  END IF;

  -- Flip the convenience flag on the enrollment.
  UPDATE family_tuition_enrollments
     SET is_split_billed = true, updated_at = now()
   WHERE id = v_enrollment_id
     AND is_split_billed = false;

  RETURN NULL;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: attendance_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attendance_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    event_type text NOT NULL,
    performed_by_parent_id uuid,
    performed_by_admin_email text,
    picked_up_by_parent_id uuid,
    picked_up_by_pickup_person_id uuid,
    picked_up_by_name_snapshot text,
    performed_at timestamp with time zone DEFAULT now() NOT NULL,
    curbside boolean DEFAULT false NOT NULL,
    notes text,
    ip_address text,
    user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    curbside_slot text,
    pickup_time text,
    source text,
    performed_by_pickup_person_id uuid,
    performed_by_name_snapshot text,
    voided_at timestamp with time zone,
    voided_by_admin_email text,
    CONSTRAINT attendance_events_event_type_check CHECK ((event_type = ANY (ARRAY['check_in'::text, 'check_out'::text, 'absent'::text, 'manual_override'::text])))
);


--
-- Name: attendance_signatures; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.attendance_signatures (
    event_id uuid NOT NULL,
    school_id uuid NOT NULL,
    png text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: autopay_run_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.autopay_run_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ran_at timestamp with time zone DEFAULT now() NOT NULL,
    invoices_attempted integer DEFAULT 0 NOT NULL,
    invoices_succeeded integer DEFAULT 0 NOT NULL,
    invoices_failed integer DEFAULT 0 NOT NULL,
    invoices_skipped integer DEFAULT 0 NOT NULL,
    duration_ms integer,
    details jsonb
);


--
-- Name: classrooms; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.classrooms (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    name text DEFAULT 'Room'::text NOT NULL,
    lead_teacher_name text
);


--
-- Name: credit_applications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.credit_applications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    credit_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    amount_cents integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT credit_applications_amount_cents_check CHECK ((amount_cents > 0))
);


--
-- Name: csv_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.csv_migrations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    filename text,
    columns jsonb DEFAULT '[]'::jsonb NOT NULL,
    row_count integer DEFAULT 0 NOT NULL,
    rows jsonb DEFAULT '[]'::jsonb NOT NULL,
    mapping jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'proposed'::text NOT NULL,
    applied_at timestamp with time zone,
    applied_summary jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: daily_attendance; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.daily_attendance (
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    date date NOT NULL,
    status text NOT NULL,
    first_check_in_at timestamp with time zone,
    last_check_out_at timestamp with time zone,
    total_minutes integer,
    curbside_pickup boolean,
    picked_up_by_name text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_check_in_at timestamp with time zone,
    custom_status text,
    custom_status_set_at timestamp with time zone,
    admin_notes text,
    admin_notes_updated_at timestamp with time zone,
    CONSTRAINT daily_attendance_status_check CHECK ((status = ANY (ARRAY['present'::text, 'absent'::text, 'partial'::text, 'not_yet'::text, 'checked_out'::text])))
);


--
-- Name: discount_applications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discount_applications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    discount_policy_id uuid NOT NULL,
    family_id uuid NOT NULL,
    amount_cents integer NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: discount_policies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.discount_policies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    kind text NOT NULL,
    display_name text NOT NULL,
    internal_note text,
    percentage_basis_points integer DEFAULT 0 NOT NULL,
    amount_cents integer DEFAULT 0 NOT NULL,
    max_discount_cents integer,
    applies_to_categories text[] DEFAULT '{}'::text[] NOT NULL,
    conditions jsonb DEFAULT '{}'::jsonb NOT NULL,
    redemption_code text,
    max_total_redemptions integer,
    max_redemptions_per_family integer DEFAULT 1 NOT NULL,
    redemption_count integer DEFAULT 0 NOT NULL,
    fa_application_id uuid,
    active_from timestamp with time zone,
    active_until timestamp with time zone,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT discount_policies_amount_cents_check CHECK ((amount_cents >= 0)),
    CONSTRAINT discount_policies_kind_check CHECK ((kind = ANY (ARRAY['auto'::text, 'code'::text, 'financial_aid'::text]))),
    CONSTRAINT discount_policies_percentage_basis_points_check CHECK (((percentage_basis_points >= 0) AND (percentage_basis_points <= 10000)))
);


--
-- Name: donor_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.donor_tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    dp_donor_id text NOT NULL,
    tag text NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: dp_donors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dp_donors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    dp_donor_id text NOT NULL,
    org_rec text,
    title text,
    first_name text,
    last_name text,
    suffix text,
    prof_title text,
    salutation text,
    opt_line text,
    address text,
    address2 text,
    city text,
    state text,
    state_descr text,
    zip text,
    email text,
    email_lower text,
    mobile_phone text,
    home_phone text,
    business_phone text,
    gift_total numeric(12,2) DEFAULT 0,
    ly_cytd numeric(12,2) DEFAULT 0,
    gifts_count integer DEFAULT 0,
    additional_notes text,
    vol_additional text,
    linkedin text,
    facebook text,
    social_media text,
    inferred_segment text,
    matched_family_id uuid,
    matched_parent_id uuid,
    match_method text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    ghl_contact_id text,
    ghl_contact_lookup_at timestamp with time zone,
    ghl_contact_lookup_result text,
    school_notes text,
    school_notes_updated_at timestamp with time zone,
    school_notes_updated_by text
);


--
-- Name: dp_gifts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dp_gifts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    dp_gift_id text NOT NULL,
    dp_donor_id text NOT NULL,
    donor_first_name text,
    donor_last_name text,
    donor_email text,
    gift_date date,
    amount numeric(12,2) DEFAULT 0,
    donor_uuid uuid,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    solicit_code text,
    solicit_code_descr text,
    sub_solicit_code text,
    sub_solicit_code_descr text,
    response_code text,
    narrative text
);


--
-- Name: enrollment_billing_shares; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.enrollment_billing_shares (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    enrollment_id uuid NOT NULL,
    parent_id uuid NOT NULL,
    share_basis_points integer NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT enrollment_billing_shares_share_basis_points_check CHECK (((share_basis_points >= 0) AND (share_basis_points <= 10000)))
);


--
-- Name: enrollment_invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.enrollment_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    form_definition_id uuid NOT NULL,
    family_id uuid NOT NULL,
    student_id uuid,
    token text NOT NULL,
    prefill jsonb DEFAULT '{}'::jsonb NOT NULL,
    internal_note text,
    created_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    consumed_at timestamp with time zone,
    consumed_submission_id uuid,
    expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL
);


--
-- Name: enrollment_status_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.enrollment_status_ledger (
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    student_name text DEFAULT ''::text NOT NULL,
    last_status text DEFAULT ''::text NOT NULL,
    notified_enrolled_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: enrollments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.enrollments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    student_id uuid NOT NULL,
    school_id uuid NOT NULL,
    academic_year text NOT NULL,
    status text DEFAULT 'enrolled'::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    classroom_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    schedule text,
    CONSTRAINT enrollments_status_check CHECK ((status = ANY (ARRAY['inquiry'::text, 'tour_scheduled'::text, 'application_submitted'::text, 'accepted'::text, 'enrolled'::text, 'waitlisted'::text, 'withdrawn'::text, 'declined'::text, 'pending'::text, 'on_hold'::text, 'alumni'::text])))
);


--
-- Name: fa_application_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fa_application_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    application_id uuid NOT NULL,
    school_id uuid NOT NULL,
    document_type text,
    display_name text NOT NULL,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    uploaded_by_parent_id uuid,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: fa_application_students; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fa_application_students (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    application_id uuid NOT NULL,
    student_id uuid NOT NULL,
    current_tuition numeric(12,2),
    requested_aid numeric(12,2),
    recommended_award numeric(12,2),
    award_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: fa_applications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fa_applications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    student_id uuid,
    academic_year text NOT NULL,
    household_size integer,
    total_annual_income numeric(12,2),
    assets_value numeric(12,2),
    current_tuition_owed numeric(12,2),
    requested_aid numeric(12,2),
    special_circumstances text,
    parent_notes text,
    status text DEFAULT 'draft'::text NOT NULL,
    recommended_award numeric(12,2),
    decision_note text,
    decided_at timestamp with time zone,
    decided_by text,
    submitted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    review_started_at timestamp with time zone,
    review_started_by text,
    responses jsonb DEFAULT '{}'::jsonb NOT NULL,
    wizard_step integer DEFAULT 1 NOT NULL,
    last_saved_at timestamp with time zone,
    ai_analysis jsonb,
    ai_analyzed_at timestamp with time zone,
    ai_analysis_model text,
    CONSTRAINT fa_applications_status_check_v2 CHECK ((status = ANY (ARRAY['draft'::text, 'submitted'::text, 'under_review'::text, 'decided'::text, 'withdrawn'::text, 'declined'::text])))
);


--
-- Name: facts_account_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts_account_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid,
    facts_student_id text NOT NULL,
    academic_year text NOT NULL,
    student_name text,
    account text NOT NULL,
    account_key text NOT NULL,
    beginning_balance_cents integer DEFAULT 0 NOT NULL,
    charges_cents integer DEFAULT 0 NOT NULL,
    credits_cents integer DEFAULT 0 NOT NULL,
    payments_cents integer DEFAULT 0 NOT NULL,
    ending_balance_cents integer DEFAULT 0 NOT NULL,
    source_file text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    credits_applied_cents integer DEFAULT 0 NOT NULL
);


--
-- Name: facts_balances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts_balances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    term text NOT NULL,
    facts_customer_number text,
    customer_name text,
    facts_student_name text,
    grade text,
    charges numeric(12,2) DEFAULT 0,
    credits numeric(12,2) DEFAULT 0,
    payments numeric(12,2) DEFAULT 0,
    remaining_amount_due numeric(12,2) DEFAULT 0,
    remaining_credit_balance numeric(12,2) DEFAULT 0,
    delinquent_balance numeric(12,2) DEFAULT 0,
    matched_student_id uuid,
    matched_family_id uuid,
    matched_customer_id uuid,
    match_method text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: facts_customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts_customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    facts_customer_number text,
    facts_customer_id text,
    first_name text,
    last_name text,
    emails text,
    state text,
    status text,
    online_code text,
    matched_family_id uuid,
    match_method text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: facts_students; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts_students (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    facts_student_id text NOT NULL,
    first_name text,
    last_name text,
    customer_name text,
    grade text,
    status text,
    matched_student_id uuid,
    match_method text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: facts_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.facts_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid,
    unique_id text NOT NULL,
    academic_year text NOT NULL,
    parent_name text,
    student_name text,
    charges jsonb DEFAULT '{}'::jsonb NOT NULL,
    credits jsonb DEFAULT '{}'::jsonb NOT NULL,
    total_charges_cents integer DEFAULT 0 NOT NULL,
    total_credits_cents integer DEFAULT 0 NOT NULL,
    net_charges_cents integer DEFAULT 0 NOT NULL,
    payments_cents integer DEFAULT 0 NOT NULL,
    credits_applied_cents integer DEFAULT 0 NOT NULL,
    remaining_balance_cents integer DEFAULT 0 NOT NULL,
    source_file text,
    imported_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: families; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.families (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    display_name text,
    notes text,
    status text DEFAULT 'active'::text NOT NULL,
    ghl_contact_id text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    platform_setup_fee_paid_at timestamp with time zone,
    stripe_customer_ids jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: family_credits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.family_credits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    amount_cents integer NOT NULL,
    remaining_cents integer NOT NULL,
    reason text,
    created_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    student_id uuid,
    CONSTRAINT family_credits_amount_cents_check CHECK ((amount_cents > 0)),
    CONSTRAINT family_credits_check CHECK (((remaining_cents >= 0) AND (remaining_cents <= amount_cents)))
);


--
-- Name: family_tuition_enrollments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.family_tuition_enrollments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    student_id uuid,
    academic_year text NOT NULL,
    tuition_grid_id uuid NOT NULL,
    payment_plan_id uuid NOT NULL,
    annual_tuition_cents integer NOT NULL,
    plan_discount_basis_points integer DEFAULT 0 NOT NULL,
    addons jsonb DEFAULT '[]'::jsonb NOT NULL,
    total_annual_cents integer NOT NULL,
    installment_count integer NOT NULL,
    schedule jsonb NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    installments_generated_at timestamp with time zone,
    internal_note text,
    created_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    is_split_billed boolean DEFAULT false NOT NULL,
    tuition_override_cents integer,
    tuition_override_reason text,
    tuition_override_set_by_email text,
    tuition_override_set_at timestamp with time zone,
    first_due_date date,
    CONSTRAINT family_tuition_enrollments_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'completed'::text, 'cancelled'::text])))
);


--
-- Name: form_reminder_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.form_reminder_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    parent_id uuid,
    email text NOT NULL,
    reminder_number integer NOT NULL,
    forms_outstanding integer NOT NULL,
    form_slugs text[] DEFAULT '{}'::text[] NOT NULL,
    provider text,
    status text NOT NULL,
    error text,
    sent_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_contact_field_values; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_contact_field_values (
    school_id uuid NOT NULL,
    ghl_contact_id text NOT NULL,
    field_key text NOT NULL,
    value text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_contact_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_contact_tags (
    school_id uuid NOT NULL,
    ghl_contact_id text NOT NULL,
    tag text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_contacts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_contacts (
    school_id uuid NOT NULL,
    ghl_contact_id text NOT NULL,
    first_name text,
    last_name text,
    email text,
    phone text,
    source text,
    contact_type text,
    date_added timestamp with time zone,
    date_updated timestamp with time zone,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_document_completions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_document_completions (
    school_id uuid NOT NULL,
    ghl_document_id text NOT NULL,
    document_name text NOT NULL,
    ghl_contact_id text,
    family_id uuid,
    student_id uuid,
    signed_at timestamp with time zone,
    az_field_set boolean DEFAULT false NOT NULL,
    imported_pdf boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_opportunities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_opportunities (
    id text NOT NULL,
    school_id uuid NOT NULL,
    ghl_contact_id text,
    pipeline_id text,
    pipeline_name text,
    stage_id text,
    stage_name text,
    status text,
    monetary_value numeric,
    last_stage_change_at timestamp with time zone,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    name text
);


--
-- Name: ghl_opportunity_stage_changes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_opportunity_stage_changes (
    id bigint NOT NULL,
    school_id uuid NOT NULL,
    opportunity_id text NOT NULL,
    ghl_contact_id text,
    pipeline_name text,
    from_stage text,
    to_stage text,
    stage_changed_at timestamp with time zone,
    seen_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ghl_opportunity_stage_changes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ghl_opportunity_stage_changes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ghl_opportunity_stage_changes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ghl_opportunity_stage_changes_id_seq OWNED BY public.ghl_opportunity_stage_changes.id;


--
-- Name: ghl_tag_changes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_tag_changes (
    id bigint NOT NULL,
    school_id uuid NOT NULL,
    ghl_contact_id text NOT NULL,
    tag text NOT NULL,
    change text NOT NULL,
    seen_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ghl_tag_changes_change_check CHECK ((change = ANY (ARRAY['added'::text, 'removed'::text])))
);


--
-- Name: ghl_tag_changes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ghl_tag_changes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: ghl_tag_changes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.ghl_tag_changes_id_seq OWNED BY public.ghl_tag_changes.id;


--
-- Name: ghl_webhook_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ghl_webhook_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid,
    event_type text NOT NULL,
    ghl_location_id text,
    ghl_contact_id text,
    payload jsonb NOT NULL,
    status text NOT NULL,
    rows_affected integer DEFAULT 0 NOT NULL,
    error_message text,
    webhook_id text,
    received_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: invoice_line_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invoice_line_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    description text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    unit_amount_cents integer NOT NULL,
    amount_cents integer NOT NULL,
    student_id uuid,
    category text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: invoices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invoices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid,
    student_id uuid,
    invoice_number text NOT NULL,
    title text NOT NULL,
    description text,
    status text DEFAULT 'draft'::text NOT NULL,
    subtotal_cents integer DEFAULT 0 NOT NULL,
    processing_fee_cents integer DEFAULT 0 NOT NULL,
    platform_fee_cents integer DEFAULT 0 NOT NULL,
    total_cents integer DEFAULT 0 NOT NULL,
    amount_paid_cents integer DEFAULT 0 NOT NULL,
    currency text DEFAULT 'usd'::text NOT NULL,
    issued_at timestamp with time zone,
    due_at timestamp with time zone NOT NULL,
    paid_at timestamp with time zone,
    voided_at timestamp with time zone,
    voided_reason text,
    source text DEFAULT 'manual'::text NOT NULL,
    source_ref jsonb,
    internal_note text,
    includes_platform_setup_fee boolean DEFAULT false NOT NULL,
    created_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    autopay_enabled boolean DEFAULT false NOT NULL,
    autopay_payment_method_id uuid,
    autopay_charge_on date,
    next_retry_at timestamp with time zone,
    retry_attempt_count integer DEFAULT 0 NOT NULL,
    last_autopay_attempted_at timestamp with time zone,
    discount_total_cents integer DEFAULT 0 NOT NULL,
    responsible_parent_id uuid,
    recipient_name text,
    recipient_email text,
    recipient_ghl_contact_id text,
    public_pay_token text,
    late_fee_applied_at timestamp with time zone,
    late_fee_applied_cents integer DEFAULT 0 NOT NULL,
    late_fee_waived_at timestamp with time zone,
    late_fee_waived_reason text,
    CONSTRAINT invoices_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'open'::text, 'paid'::text, 'partially_paid'::text, 'voided'::text, 'refunded'::text, 'partially_refunded'::text])))
);


--
-- Name: onboarding_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.onboarding_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    onboarding_id uuid NOT NULL,
    task_key text NOT NULL,
    title text,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    status text DEFAULT 'uploaded'::text NOT NULL,
    review_note text,
    reviewed_by_email text,
    uploaded_by text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT onboarding_documents_size_bytes_check CHECK ((size_bytes >= 0))
);


--
-- Name: onboarding_guides; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.onboarding_guides (
    task_key text NOT NULL,
    guide_url text,
    guide_label text,
    video_url text,
    updated_by_email text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: onboarding_task_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.onboarding_task_state (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    onboarding_id uuid NOT NULL,
    task_key text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    submitted_at timestamp with time zone,
    reviewed_by_email text,
    review_note text,
    applied_to_ghl_at timestamp with time zone,
    applied_by_email text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: p2_tag_mirror_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.p2_tag_mirror_ledger (
    school_id uuid NOT NULL,
    ghl_contact_id text NOT NULL,
    tag text NOT NULL,
    mirrored_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: parent_magic_link_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_magic_link_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    email text NOT NULL,
    school_id uuid,
    parent_id uuid,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    request_ip text,
    request_user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    multi_use boolean DEFAULT false NOT NULL
);


--
-- Name: parent_password_reset_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_password_reset_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    parent_id uuid NOT NULL,
    school_id uuid NOT NULL,
    email text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    request_ip text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: parent_portal_audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_portal_audit_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid,
    parent_id uuid,
    family_id uuid,
    event_type text NOT NULL,
    detail jsonb,
    ip text,
    user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: parent_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    parent_id uuid NOT NULL,
    school_id uuid NOT NULL,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    ip text,
    user_agent text,
    revoked_at timestamp with time zone
);


--
-- Name: parent_student_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_student_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    parent_id uuid NOT NULL,
    student_id uuid NOT NULL,
    relationship text,
    is_primary_for_student boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: parent_uploads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parent_uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    parent_id uuid,
    student_id uuid,
    form_id uuid,
    display_name text NOT NULL,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    notes text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    acknowledged_at timestamp with time zone,
    acknowledged_by_email text,
    ghl_media_id text,
    ghl_media_url text,
    ghl_conversation_id text,
    ghl_message_id text,
    ghl_synced_at timestamp with time zone,
    ghl_sync_error text,
    CONSTRAINT parent_uploads_size_bytes_check CHECK (((size_bytes > 0) AND (size_bytes <= 10485760)))
);


--
-- Name: parents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.parents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    family_id uuid NOT NULL,
    school_id uuid NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    role text DEFAULT 'parent'::text,
    email text,
    first_name text,
    last_name text,
    phone text,
    ghl_contact_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    password_hash text,
    password_set_at timestamp with time zone,
    is_private_from_co_parents boolean DEFAULT false NOT NULL,
    pin_hash text,
    pin_set_at timestamp with time zone,
    pin_lookup text,
    pin_encrypted bytea,
    pin_iv bytea,
    pin_tag bytea,
    portal_invited_at timestamp with time zone
);


--
-- Name: payment_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    stripe_account_id text NOT NULL,
    stripe_account_type text DEFAULT 'standard'::text NOT NULL,
    charges_enabled boolean DEFAULT false NOT NULL,
    payouts_enabled boolean DEFAULT false NOT NULL,
    details_submitted boolean DEFAULT false NOT NULL,
    requirements_currently_due jsonb,
    connected_by_email text,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    last_synced_at timestamp with time zone,
    disconnected_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payment_accounts_stripe_account_type_check CHECK ((stripe_account_type = ANY (ARRAY['standard'::text, 'express'::text, 'custom'::text])))
);


--
-- Name: payment_methods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_methods (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    added_by_parent_id uuid,
    stripe_payment_method_id text NOT NULL,
    stripe_customer_id text NOT NULL,
    type text NOT NULL,
    brand text,
    last4 text,
    exp_month integer,
    exp_year integer,
    is_default boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payment_methods_type_check CHECK ((type = ANY (ARRAY['card'::text, 'us_bank_account'::text])))
);


--
-- Name: payment_plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_plans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    slug text NOT NULL,
    display_name text NOT NULL,
    description text,
    installment_count integer NOT NULL,
    discount_basis_points integer DEFAULT 0 NOT NULL,
    schedule_template jsonb NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    first_due_month_day text,
    CONSTRAINT payment_plans_first_due_month_day_check CHECK (((first_due_month_day IS NULL) OR (first_due_month_day ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'::text)))
);


--
-- Name: payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    invoice_id uuid,
    family_id uuid,
    stripe_payment_intent_id text,
    stripe_charge_id text,
    stripe_payment_method_id text,
    stripe_payment_method_type text,
    amount_cents integer NOT NULL,
    fee_cents integer DEFAULT 0 NOT NULL,
    platform_fee_cents integer DEFAULT 0 NOT NULL,
    destination_amount_cents integer,
    status text NOT NULL,
    failure_code text,
    failure_message text,
    paid_by_parent_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'succeeded'::text, 'failed'::text, 'refunded'::text, 'partially_refunded'::text])))
);


--
-- Name: pickup_person_students; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pickup_person_students (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pickup_person_id uuid NOT NULL,
    student_id uuid NOT NULL,
    school_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: pickup_persons; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pickup_persons (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    added_by_parent_id uuid NOT NULL,
    name text NOT NULL,
    relationship text NOT NULL,
    phone text,
    notes text,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    pin_hash text,
    pin_set_at timestamp with time zone,
    pin_expires_at timestamp with time zone,
    is_temporary boolean DEFAULT false NOT NULL,
    family_id uuid NOT NULL,
    pin_lookup text
);


--
-- Name: pickup_pin_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pickup_pin_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    pickup_person_id uuid,
    pin_prefix text,
    succeeded boolean NOT NULL,
    attempted_at timestamp with time zone DEFAULT now() NOT NULL,
    ip_address text,
    user_agent text,
    parent_id uuid
);


--
-- Name: portal_form_definitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_definitions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    slug text NOT NULL,
    display_name text NOT NULL,
    description text,
    category text,
    per_student boolean DEFAULT false NOT NULL,
    required_for text,
    is_active boolean DEFAULT true NOT NULL,
    field_schema jsonb DEFAULT '[]'::jsonb NOT NULL,
    ghl_writeback jsonb DEFAULT '[]'::jsonb NOT NULL,
    one_submission_per_year boolean DEFAULT true NOT NULL,
    resubmission_allowed boolean DEFAULT false NOT NULL,
    fee_amount numeric(10,2),
    admin_notes text,
    needs_review boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    legacy_completion_field_key text,
    payment_config jsonb,
    allow_addendum boolean DEFAULT false NOT NULL,
    confirmation_message text,
    confirmation_redirect_url text,
    notify_emails text[] DEFAULT '{}'::text[] NOT NULL,
    webhook_urls text[] DEFAULT '{}'::text[] NOT NULL,
    audience text DEFAULT 'parents'::text NOT NULL,
    applies_to jsonb,
    notifications_enabled boolean DEFAULT true NOT NULL,
    list_in_checklist boolean DEFAULT true NOT NULL,
    allow_multiple_submissions boolean DEFAULT false NOT NULL,
    submit_tags text[] DEFAULT '{}'::text[] NOT NULL,
    is_optional boolean DEFAULT false NOT NULL,
    add_another_label text,
    CONSTRAINT portal_form_definitions_audience_check CHECK ((audience = ANY (ARRAY['parents'::text, 'staff'::text])))
);


--
-- Name: portal_form_dismissals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_dismissals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    parent_id uuid,
    form_definition_id uuid NOT NULL,
    dismissed_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: portal_form_pdf_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_pdf_templates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    form_definition_id uuid NOT NULL,
    file_name text NOT NULL,
    file_bytes bytea NOT NULL,
    page_count integer,
    field_inventory jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: portal_form_submission_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_submission_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    submission_id uuid NOT NULL,
    school_id uuid NOT NULL,
    field_key text NOT NULL,
    display_name text NOT NULL,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    uploaded_by_parent_id uuid,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: portal_form_submissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_submissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    form_definition_id uuid NOT NULL,
    family_id uuid,
    parent_id uuid,
    student_id uuid,
    academic_year text DEFAULT '2025-26'::text NOT NULL,
    responses jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'submitted'::text NOT NULL,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    voided_at timestamp with time zone,
    voided_by_admin_email text,
    voided_reason text,
    ghl_synced_at timestamp with time zone,
    ghl_sync_error text,
    fee_amount_charged numeric(10,2),
    payment_status text,
    payment_reference text,
    ip_address text,
    user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    legacy_source text,
    invoice_id uuid,
    is_addendum boolean DEFAULT false NOT NULL,
    parent_submission_id uuid,
    addendum_fields text[],
    is_test boolean DEFAULT false NOT NULL,
    submitter_email text,
    assigned_to_email text,
    scheduled_date date,
    admin_notes text,
    acknowledged_at timestamp with time zone,
    scheduled_at timestamp with time zone,
    completed_at timestamp with time zone,
    resolved_status text DEFAULT 'pending'::text NOT NULL,
    cosign_status text,
    cosign_email text,
    cosign_name text,
    cosign_token text,
    cosign_sent_at timestamp with time zone,
    cosign_signed_at timestamp with time zone,
    cosign_signature text,
    cosign_ip text,
    CONSTRAINT portal_form_submissions_cosign_status_check CHECK ((cosign_status = ANY (ARRAY['awaiting'::text, 'signed'::text, 'declined'::text]))),
    CONSTRAINT portal_form_submissions_real_has_family_parent CHECK (((is_test = true) OR (submitter_email IS NOT NULL) OR ((family_id IS NOT NULL) AND (parent_id IS NOT NULL)))),
    CONSTRAINT portal_form_submissions_resolved_status_check CHECK ((resolved_status = ANY (ARRAY['pending'::text, 'acknowledged'::text, 'scheduled'::text, 'completed'::text, 'rejected'::text]))),
    CONSTRAINT portal_form_submissions_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'submitted'::text, 'pending_payment'::text, 'paid'::text, 'voided'::text, 'legacy_imported'::text])))
);


--
-- Name: portal_form_views; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_form_views (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    parent_id uuid NOT NULL,
    family_id uuid,
    form_definition_id uuid NOT NULL,
    first_viewed_at timestamp with time zone DEFAULT now() NOT NULL,
    last_viewed_at timestamp with time zone DEFAULT now() NOT NULL,
    view_count integer DEFAULT 1 NOT NULL
);


--
-- Name: portal_migration_flags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_migration_flags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    student_id uuid,
    form_definition_id uuid,
    flag_kind text NOT NULL,
    flag_message text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by_parent_id uuid,
    resolution_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT portal_migration_flags_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'dismissed'::text, 'resolved'::text])))
);


--
-- Name: portal_notification_recipients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_notification_recipients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    notification_id uuid NOT NULL,
    school_id uuid NOT NULL,
    parent_id uuid NOT NULL,
    family_id uuid,
    read_at timestamp with time zone,
    dismissed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: portal_notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.portal_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    link_url text,
    link_label text,
    pinned boolean DEFAULT false NOT NULL,
    audience jsonb DEFAULT '{}'::jsonb NOT NULL,
    audience_label text,
    recipient_count integer DEFAULT 0 NOT NULL,
    created_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: product_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_purchases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    product_id uuid NOT NULL,
    family_id uuid,
    student_id uuid,
    purchaser_email text,
    purchaser_name text,
    purchaser_phone text,
    ghl_contact_id text,
    quantity integer DEFAULT 1 NOT NULL,
    unit_amount_cents integer NOT NULL,
    total_amount_cents integer NOT NULL,
    stripe_payment_intent_id text,
    stripe_subscription_id text,
    stripe_charge_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    source text DEFAULT 'portal'::text NOT NULL,
    source_ref text,
    ip_address text,
    user_agent text,
    refunded_at timestamp with time zone,
    refunded_amount_cents integer DEFAULT 0 NOT NULL,
    refund_reason text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT product_purchases_source_check CHECK ((source = ANY (ARRAY['portal'::text, 'hosted_link'::text, 'ghl_form'::text, 'admin_manual'::text]))),
    CONSTRAINT product_purchases_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text, 'canceled'::text, 'refunded'::text])))
);


--
-- Name: school_branding; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_branding (
    school_id uuid NOT NULL,
    display_name text,
    logo_url text,
    primary_color text,
    primary_color_soft text,
    primary_color_fg text,
    support_email text,
    support_phone text,
    footer_html text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    custom_host text,
    completion_tag text,
    portal_hidden_nav text[],
    enrollment_tag text,
    pipeline_move_from_stage text,
    pipeline_move_to_stage text,
    reminders_enabled boolean DEFAULT false NOT NULL,
    reminder_interval_days integer DEFAULT 7 NOT NULL,
    reminder_max_count integer,
    reminder_send_hour_local integer DEFAULT 9 NOT NULL,
    reminder_timezone text DEFAULT 'America/New_York'::text NOT NULL,
    reminder_honor_ghl_completion boolean DEFAULT false NOT NULL,
    email_from_address text,
    email_from_name text,
    email_reply_to_address text,
    admin_change_notification_email text,
    email_provider text DEFAULT 'resend'::text NOT NULL,
    portal_nav_labels jsonb,
    CONSTRAINT school_branding_email_provider_chk CHECK ((email_provider = ANY (ARRAY['resend'::text, 'ghl'::text])))
);


--
-- Name: school_dashboards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_dashboards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    dashboard_slug text NOT NULL,
    display_name text NOT NULL,
    description text,
    layout jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_enabled boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_document_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_document_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    key text NOT NULL,
    label text NOT NULL,
    sort_order integer DEFAULT 100 NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    title text NOT NULL,
    description text,
    category text,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    uploaded_by_email text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT school_documents_size_bytes_check CHECK ((size_bytes >= 0))
);


--
-- Name: school_facts_import_mappings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_facts_import_mappings (
    school_id uuid NOT NULL,
    field_mapping jsonb DEFAULT '{}'::jsonb NOT NULL,
    plan_name_aliases jsonb DEFAULT '{}'::jsonb NOT NULL,
    academic_year text,
    last_used_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_facts_imports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_facts_imports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    academic_year text NOT NULL,
    initiated_by text,
    raw_csv text,
    headers text[],
    total_rows integer DEFAULT 0 NOT NULL,
    rows_matched integer DEFAULT 0 NOT NULL,
    rows_inserted integer DEFAULT 0 NOT NULL,
    rows_updated integer DEFAULT 0 NOT NULL,
    rows_skipped integer DEFAULT 0 NOT NULL,
    rows_errored integer DEFAULT 0 NOT NULL,
    row_log jsonb DEFAULT '[]'::jsonb NOT NULL,
    field_mapping_used jsonb,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT school_facts_imports_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'previewing'::text, 'committed'::text, 'failed'::text, 'aborted'::text])))
);


--
-- Name: school_field_catalog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_field_catalog (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    field_key text NOT NULL,
    ghl_field_id text,
    label text,
    data_type text,
    options jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_core boolean DEFAULT false NOT NULL,
    surfaced boolean DEFAULT false NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    missing_since timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_field_schemas; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_field_schemas (
    school_id uuid NOT NULL,
    family_fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    parent2_fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    student_fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    max_student_slots integer DEFAULT 4 NOT NULL,
    default_academic_year text DEFAULT '2026-27'::text NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    allow_parent_only_families boolean DEFAULT false NOT NULL,
    CONSTRAINT school_field_schemas_max_student_slots_check CHECK (((max_student_slots >= 1) AND (max_student_slots <= 10)))
);


--
-- Name: school_filter_catalog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_filter_catalog (
    school_id uuid NOT NULL,
    attr_key text NOT NULL,
    attr_type text NOT NULL,
    label text NOT NULL,
    ghl_field_id text,
    data_type text,
    sample_values jsonb DEFAULT '[]'::jsonb NOT NULL,
    value_count integer DEFAULT 0 NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_financial_aid_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_financial_aid_settings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    is_enabled boolean DEFAULT false NOT NULL,
    active_academic_year text DEFAULT '2026-27'::text NOT NULL,
    application_open boolean DEFAULT true NOT NULL,
    application_deadline date,
    intro_copy_markdown text,
    required_document_types text[] DEFAULT ARRAY[]::text[] NOT NULL,
    max_award_per_student_cents integer DEFAULT 5000000 NOT NULL,
    admin_notify_emails text[] DEFAULT ARRAY[]::text[] NOT NULL,
    decision_letter_template text,
    signature_name text,
    signature_title text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    max_award_pct_of_tuition numeric(5,4),
    min_family_contribution_pct numeric(5,4),
    policy_notes text,
    regional_col_multiplier numeric(4,2) DEFAULT 1.00,
    regional_col_label text
);


--
-- Name: school_forms; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_forms (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    display_name text NOT NULL,
    description text,
    completion_field_key text NOT NULL,
    fill_out_url text,
    per_student boolean DEFAULT false NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_menu_assets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_menu_assets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    slot text NOT NULL,
    display_label text,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    contents bytea NOT NULL,
    uploaded_by text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT school_menu_assets_size_bytes_check CHECK (((size_bytes > 0) AND (size_bytes <= ((15 * 1024) * 1024))))
);


--
-- Name: school_menu_editors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_menu_editors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    email text NOT NULL,
    name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_onboarding; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_onboarding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid,
    ghl_contact_id text,
    ghl_location_id text,
    school_name text NOT NULL,
    contact_name text,
    contact_email text NOT NULL,
    stage text DEFAULT 'invited'::text NOT NULL,
    percent_complete integer DEFAULT 0 NOT NULL,
    target_launch_date date,
    assigned_ops_email text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_reminded_at timestamp with time zone,
    last_status_at timestamp with time zone,
    archived_at timestamp with time zone,
    CONSTRAINT school_onboarding_percent_complete_check CHECK (((percent_complete >= 0) AND (percent_complete <= 100)))
);


--
-- Name: school_payment_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_payment_config (
    school_id uuid NOT NULL,
    pass_card_fee boolean DEFAULT true NOT NULL,
    pass_ach_fee boolean DEFAULT false NOT NULL,
    processing_fee_label text DEFAULT 'Processing fee'::text NOT NULL,
    autopay_days integer[] DEFAULT ARRAY[1, 15] NOT NULL,
    late_fee_amount_cents integer DEFAULT 0 NOT NULL,
    late_fee_grace_days integer DEFAULT 3 NOT NULL,
    retry_schedule_days integer[] DEFAULT ARRAY[1, 3, 7] NOT NULL,
    invoice_number_prefix text DEFAULT 'INV'::text NOT NULL,
    next_invoice_number integer DEFAULT 1 NOT NULL,
    default_currency text DEFAULT 'usd'::text NOT NULL,
    ach_enabled boolean DEFAULT true NOT NULL,
    card_enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    waive_platform_setup_fee boolean DEFAULT false NOT NULL,
    enrollment_fee_cutoff_date date,
    enrollment_fee_early_cents integer,
    enrollment_fee_late_cents integer,
    monthly_plan_admin_fee_bp integer DEFAULT 0 NOT NULL,
    annual_plan_discount_bp integer DEFAULT 0 NOT NULL,
    plan_change_fee_cents integer DEFAULT 0 NOT NULL,
    withdrawal_fee_cents integer DEFAULT 0 NOT NULL,
    withdrawal_notice_days integer DEFAULT 30 NOT NULL,
    billing_active boolean DEFAULT false NOT NULL,
    billing_activated_at timestamp with time zone,
    billing_activated_by_email text,
    ghl_receipt_webhook_url text,
    autopay_default_on boolean DEFAULT true NOT NULL,
    autopay_oneoff_after_days integer,
    discount_rules jsonb,
    late_fee_escalations jsonb DEFAULT '[]'::jsonb NOT NULL,
    late_fee_tuition_only boolean DEFAULT false NOT NULL
);


--
-- Name: school_products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_products (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    description text,
    category text,
    image_url text,
    product_type text NOT NULL,
    price_cents integer,
    suggested_amounts_cents integer[],
    donation_min_cents integer,
    recurring_interval text,
    recurring_installment_count integer,
    recurring_first_charge_date date,
    per_student boolean DEFAULT false NOT NULL,
    max_quantity integer,
    available_to text DEFAULT 'both'::text NOT NULL,
    available_from timestamp with time zone,
    available_until timestamp with time zone,
    stripe_product_id text,
    stripe_price_id text,
    ghl_writeback_field text,
    ghl_workflow_id text,
    is_active boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    internal_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT school_products_available_to_check CHECK ((available_to = ANY (ARRAY['parents'::text, 'public'::text, 'both'::text]))),
    CONSTRAINT school_products_product_type_check CHECK ((product_type = ANY (ARRAY['one_time'::text, 'recurring'::text, 'donation'::text]))),
    CONSTRAINT school_products_recurring_interval_check CHECK ((recurring_interval = ANY (ARRAY['month'::text, 'year'::text])))
);


--
-- Name: school_shared_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_shared_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    title text NOT NULL,
    description text,
    category text,
    file_name text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    file_bytes bytea NOT NULL,
    include_audience jsonb,
    exclude_audience jsonb,
    audience_label text,
    is_active boolean DEFAULT true NOT NULL,
    uploaded_by text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT school_shared_documents_size_bytes_check CHECK (((size_bytes > 0) AND (size_bytes <= 10485760)))
);


--
-- Name: school_staff; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_staff (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    email text NOT NULL,
    name text,
    role text DEFAULT 'admin'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_staff_directory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_staff_directory (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    email text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: school_tag_catalog; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.school_tag_catalog (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    tag text NOT NULL,
    is_reserved boolean DEFAULT false NOT NULL,
    surfaced boolean DEFAULT false NOT NULL,
    contact_count integer DEFAULT 0 NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: schools; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schools (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text,
    ghl_location_id text,
    require_staff_login boolean DEFAULT false,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    custom_host text,
    sync_mode text DEFAULT 'snapshot'::text NOT NULL,
    website_origin text,
    CONSTRAINT schools_sync_mode_check CHECK ((sync_mode = ANY (ARRAY['snapshot'::text, 'attributes_only'::text, 'off'::text])))
);


--
-- Name: staff_login_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_login_tokens (
    token text NOT NULL,
    staff_id uuid NOT NULL,
    school_id uuid NOT NULL,
    email text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    request_ip text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: stripe_webhook_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stripe_webhook_log (
    event_id text NOT NULL,
    event_type text NOT NULL,
    payload jsonb,
    processed_at timestamp with time zone DEFAULT now() NOT NULL,
    school_id uuid,
    stripe_account_id text,
    livemode boolean,
    status text DEFAULT 'received'::text NOT NULL,
    error_message text,
    stripe_created_at timestamp with time zone,
    received_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: student_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    title text NOT NULL,
    category text,
    description text,
    file_name text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    file_bytes bytea,
    storage_path text,
    uploaded_by text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    visible_to_teacher boolean DEFAULT true NOT NULL,
    visible_to_parent boolean DEFAULT false NOT NULL,
    expires_at date,
    is_complete boolean DEFAULT true NOT NULL,
    CONSTRAINT student_documents_check CHECK (((file_bytes IS NOT NULL) OR (storage_path IS NOT NULL))),
    CONSTRAINT student_documents_size_bytes_check CHECK (((size_bytes > 0) AND (size_bytes <= 52428800)))
);


--
-- Name: student_health_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_health_profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    emergency_contact_name text,
    emergency_contact_relationship text,
    emergency_contact_phone text,
    emergency_contact_alt_phone text,
    primary_doctor_name text,
    primary_doctor_phone text,
    preferred_hospital text,
    health_insurance_provider text,
    health_insurance_policy_number text,
    allergies text,
    current_medications text,
    medical_conditions text,
    can_take_otc_medication boolean,
    can_apply_sunscreen boolean,
    can_apply_insect_repellent boolean,
    can_be_transported_by_school boolean,
    reviewed_by_parent_id uuid,
    reviewed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: student_immunization_doses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_immunization_doses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    vaccine_code text NOT NULL,
    dose_number integer NOT NULL,
    date_administered date,
    status_override text,
    source text DEFAULT 'office'::text NOT NULL,
    notes text,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT student_immunization_doses_dose_number_check CHECK (((dose_number >= 1) AND (dose_number <= 6))),
    CONSTRAINT student_immunization_doses_source_check CHECK ((source = ANY (ARRAY['office'::text, 'parent'::text, 'import'::text, 'transparent_classroom'::text]))),
    CONSTRAINT student_immunization_doses_status_override_check CHECK ((status_override = ANY (ARRAY['not_applicable'::text, 'skipped'::text])))
);


--
-- Name: student_immunization_profile; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_immunization_profile (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    certificate_on_file boolean DEFAULT false NOT NULL,
    certificate_document_id uuid,
    all_vaccine_exemption text DEFAULT 'none'::text NOT NULL,
    in_process boolean DEFAULT false NOT NULL,
    in_process_note text,
    report_context_override text,
    notes text,
    reviewed_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT student_immunization_profile_all_vaccine_exemption_check CHECK ((all_vaccine_exemption = ANY (ARRAY['none'::text, 'medical'::text, 'religious'::text]))),
    CONSTRAINT student_immunization_profile_report_context_override_check CHECK ((report_context_override = ANY (ARRAY['child_care'::text, 'kindergarten'::text, 'grade_7'::text, 'grade_12'::text])))
);


--
-- Name: student_notes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    author_email text DEFAULT ''::text NOT NULL,
    author_name text DEFAULT ''::text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: student_pickup_restrictions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_pickup_restrictions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    person_name text NOT NULL,
    relationship text,
    reason text,
    notes text,
    active boolean DEFAULT true NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: student_vaccine_flags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.student_vaccine_flags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    student_id uuid NOT NULL,
    vaccine_code text NOT NULL,
    exemption text DEFAULT 'none'::text NOT NULL,
    immunity_documented boolean DEFAULT false NOT NULL,
    not_required boolean DEFAULT false NOT NULL,
    note text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT student_vaccine_flags_exemption_check CHECK ((exemption = ANY (ARRAY['none'::text, 'medical'::text, 'religious'::text])))
);


--
-- Name: students; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.students (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    family_id uuid NOT NULL,
    first_name text,
    last_name text,
    status text DEFAULT 'active'::text NOT NULL,
    grade text,
    classroom text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    ghl_contact_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    preferred_name text,
    school_id uuid,
    date_of_birth text,
    gender text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sync_attention; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sync_attention (
    school_id uuid NOT NULL,
    item_key text NOT NULL,
    message text NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_alerted_at timestamp with time zone,
    resolved_at timestamp with time zone
);


--
-- Name: sync_health; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sync_health (
    school_id uuid NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    last_error text,
    last_ok_at timestamp with time zone,
    last_failure_at timestamp with time zone,
    last_alerted_at timestamp with time zone
);


--
-- Name: tuition_grids; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tuition_grids (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    academic_year text NOT NULL,
    program text NOT NULL,
    grade_level text,
    display_name text NOT NULL,
    annual_tuition_cents integer NOT NULL,
    addons jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: votel_form_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_form_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    votel_form_id uuid NOT NULL,
    version text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    family_id uuid,
    student_id uuid,
    academic_year text NOT NULL,
    due_date date,
    required boolean DEFAULT false NOT NULL,
    eligibility jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT votel_form_assignments_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text, 'unpublished'::text, 'closed'::text])))
);


--
-- Name: votel_form_imports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_form_imports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    votel_form_id uuid NOT NULL,
    version text NOT NULL,
    schema_hash text NOT NULL,
    status text DEFAULT 'pending_review'::text NOT NULL,
    nodes jsonb NOT NULL,
    compat_report jsonb NOT NULL,
    writable_contact_fields text[] DEFAULT '{}'::text[] NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    approved_by text,
    approved_at timestamp with time zone,
    CONSTRAINT votel_form_imports_status_check CHECK ((status = ANY (ARRAY['pending_review'::text, 'approved'::text, 'rejected'::text])))
);


--
-- Name: votel_forms; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_forms (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    votel_form_id uuid NOT NULL,
    name text NOT NULL,
    slug text,
    state text DEFAULT 'registered'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT votel_forms_state_check CHECK ((state = ANY (ARRAY['registered'::text, 'archived'::text])))
);


--
-- Name: votel_parent_contacts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_parent_contacts (
    parent_id uuid NOT NULL,
    votel_contact_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: votel_school_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_school_accounts (
    school_id uuid NOT NULL,
    votel_account_id uuid NOT NULL,
    api_key_ref text DEFAULT 'VOTEL_API_KEY'::text NOT NULL,
    writes_enabled boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: votel_student_slots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_student_slots (
    student_id uuid NOT NULL,
    slot smallint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT votel_student_slots_slot_check CHECK (((slot >= 1) AND (slot <= 12)))
);


--
-- Name: votel_submission_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_submission_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    submission_id uuid NOT NULL,
    school_id uuid NOT NULL,
    field_key text NOT NULL,
    original_filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes integer NOT NULL,
    sha256 text NOT NULL,
    contents bytea NOT NULL,
    uploaded_by_parent_id uuid,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT votel_submission_files_size_bytes_check CHECK (((size_bytes > 0) AND (size_bytes <= 10485760)))
);


--
-- Name: votel_submissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.votel_submissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    family_id uuid NOT NULL,
    parent_id uuid NOT NULL,
    student_id uuid,
    assignment_id uuid NOT NULL,
    votel_form_id uuid NOT NULL,
    form_version text NOT NULL,
    idempotency_key text NOT NULL,
    answers jsonb NOT NULL,
    patch jsonb,
    sync_status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error text,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT votel_submissions_sync_status_check CHECK ((sync_status = ANY (ARRAY['pending'::text, 'in_flight'::text, 'synced'::text, 'failed'::text, 'unverified'::text, 'failed_permanent'::text, 'no_changes'::text, 'conflict'::text])))
);


--
-- Name: website_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    section text DEFAULT 'newsletter'::text NOT NULL,
    label text NOT NULL,
    period_month date,
    original_filename text NOT NULL,
    mime_type text DEFAULT 'application/pdf'::text NOT NULL,
    size_bytes integer DEFAULT 0 NOT NULL,
    contents bytea NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    is_published boolean DEFAULT true NOT NULL,
    uploaded_by_email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: website_enquiries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_enquiries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    first_name text NOT NULL,
    last_name text,
    email text NOT NULL,
    phone text,
    program text,
    message text,
    intent text DEFAULT 'contact'::text NOT NULL,
    ghl_contact_id text,
    ghl_error text,
    source_origin text,
    source_ip text,
    user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    details jsonb
);


--
-- Name: website_gallery_albums; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_gallery_albums (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    school_id uuid NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    description text,
    cover_photo_id uuid,
    "position" integer DEFAULT 0 NOT NULL,
    is_published boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: website_gallery_photos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_gallery_photos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    album_id uuid NOT NULL,
    school_id uuid NOT NULL,
    full_bytes bytea NOT NULL,
    thumb_bytes bytea NOT NULL,
    mime text DEFAULT 'image/jpeg'::text NOT NULL,
    width integer,
    height integer,
    thumb_width integer,
    thumb_height integer,
    caption text,
    size_bytes integer DEFAULT 0 NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: widget_fetch_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.widget_fetch_log (
    id bigint NOT NULL,
    school_id uuid NOT NULL,
    dashboard_slug text,
    widget_id text NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    duration_ms integer,
    cache_hit boolean DEFAULT false NOT NULL,
    error text
);


--
-- Name: widget_fetch_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.widget_fetch_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: widget_fetch_log_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.widget_fetch_log_id_seq OWNED BY public.widget_fetch_log.id;


--
-- Name: ghl_opportunity_stage_changes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_opportunity_stage_changes ALTER COLUMN id SET DEFAULT nextval('public.ghl_opportunity_stage_changes_id_seq'::regclass);


--
-- Name: ghl_tag_changes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_tag_changes ALTER COLUMN id SET DEFAULT nextval('public.ghl_tag_changes_id_seq'::regclass);


--
-- Name: widget_fetch_log id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_fetch_log ALTER COLUMN id SET DEFAULT nextval('public.widget_fetch_log_id_seq'::regclass);


--
-- Name: attendance_events attendance_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_pkey PRIMARY KEY (id);


--
-- Name: attendance_signatures attendance_signatures_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_signatures
    ADD CONSTRAINT attendance_signatures_pkey PRIMARY KEY (event_id);


--
-- Name: autopay_run_log autopay_run_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.autopay_run_log
    ADD CONSTRAINT autopay_run_log_pkey PRIMARY KEY (id);


--
-- Name: classrooms classrooms_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.classrooms
    ADD CONSTRAINT classrooms_pkey PRIMARY KEY (id);


--
-- Name: credit_applications credit_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_applications
    ADD CONSTRAINT credit_applications_pkey PRIMARY KEY (id);


--
-- Name: csv_migrations csv_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.csv_migrations
    ADD CONSTRAINT csv_migrations_pkey PRIMARY KEY (id);


--
-- Name: daily_attendance daily_attendance_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.daily_attendance
    ADD CONSTRAINT daily_attendance_pkey PRIMARY KEY (school_id, student_id, date);


--
-- Name: discount_applications discount_applications_invoice_id_discount_policy_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_invoice_id_discount_policy_id_key UNIQUE (invoice_id, discount_policy_id);


--
-- Name: discount_applications discount_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_pkey PRIMARY KEY (id);


--
-- Name: discount_policies discount_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_policies
    ADD CONSTRAINT discount_policies_pkey PRIMARY KEY (id);


--
-- Name: discount_policies discount_policies_school_id_redemption_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_policies
    ADD CONSTRAINT discount_policies_school_id_redemption_code_key UNIQUE (school_id, redemption_code);


--
-- Name: donor_tags donor_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.donor_tags
    ADD CONSTRAINT donor_tags_pkey PRIMARY KEY (id);


--
-- Name: donor_tags donor_tags_school_id_dp_donor_id_tag_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.donor_tags
    ADD CONSTRAINT donor_tags_school_id_dp_donor_id_tag_key UNIQUE (school_id, dp_donor_id, tag);


--
-- Name: dp_donors dp_donors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_donors
    ADD CONSTRAINT dp_donors_pkey PRIMARY KEY (id);


--
-- Name: dp_donors dp_donors_school_id_dp_donor_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_donors
    ADD CONSTRAINT dp_donors_school_id_dp_donor_id_key UNIQUE (school_id, dp_donor_id);


--
-- Name: dp_gifts dp_gifts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_gifts
    ADD CONSTRAINT dp_gifts_pkey PRIMARY KEY (id);


--
-- Name: dp_gifts dp_gifts_school_id_dp_gift_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_gifts
    ADD CONSTRAINT dp_gifts_school_id_dp_gift_id_key UNIQUE (school_id, dp_gift_id);


--
-- Name: enrollment_billing_shares enrollment_billing_shares_enrollment_id_parent_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_billing_shares
    ADD CONSTRAINT enrollment_billing_shares_enrollment_id_parent_id_key UNIQUE (enrollment_id, parent_id);


--
-- Name: enrollment_billing_shares enrollment_billing_shares_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_billing_shares
    ADD CONSTRAINT enrollment_billing_shares_pkey PRIMARY KEY (id);


--
-- Name: enrollment_invites enrollment_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_pkey PRIMARY KEY (id);


--
-- Name: enrollment_invites enrollment_invites_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_token_key UNIQUE (token);


--
-- Name: enrollment_status_ledger enrollment_status_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_status_ledger
    ADD CONSTRAINT enrollment_status_ledger_pkey PRIMARY KEY (school_id, student_id);


--
-- Name: enrollments enrollments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollments
    ADD CONSTRAINT enrollments_pkey PRIMARY KEY (id);


--
-- Name: fa_application_files fa_application_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_files
    ADD CONSTRAINT fa_application_files_pkey PRIMARY KEY (id);


--
-- Name: fa_application_students fa_application_students_application_id_student_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_students
    ADD CONSTRAINT fa_application_students_application_id_student_id_key UNIQUE (application_id, student_id);


--
-- Name: fa_application_students fa_application_students_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_students
    ADD CONSTRAINT fa_application_students_pkey PRIMARY KEY (id);


--
-- Name: fa_applications fa_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_applications
    ADD CONSTRAINT fa_applications_pkey PRIMARY KEY (id);


--
-- Name: facts_account_ledger facts_account_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_account_ledger
    ADD CONSTRAINT facts_account_ledger_pkey PRIMARY KEY (id);


--
-- Name: facts_account_ledger facts_account_ledger_school_id_academic_year_facts_student__key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_account_ledger
    ADD CONSTRAINT facts_account_ledger_school_id_academic_year_facts_student__key UNIQUE (school_id, academic_year, facts_student_id, account_key);


--
-- Name: facts_balances facts_balances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_balances
    ADD CONSTRAINT facts_balances_pkey PRIMARY KEY (id);


--
-- Name: facts_customers facts_customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_customers
    ADD CONSTRAINT facts_customers_pkey PRIMARY KEY (id);


--
-- Name: facts_customers facts_customers_school_id_facts_customer_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_customers
    ADD CONSTRAINT facts_customers_school_id_facts_customer_number_key UNIQUE (school_id, facts_customer_number);


--
-- Name: facts_students facts_students_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_students
    ADD CONSTRAINT facts_students_pkey PRIMARY KEY (id);


--
-- Name: facts_students facts_students_school_id_facts_student_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_students
    ADD CONSTRAINT facts_students_school_id_facts_student_id_key UNIQUE (school_id, facts_student_id);


--
-- Name: facts_transactions facts_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_transactions
    ADD CONSTRAINT facts_transactions_pkey PRIMARY KEY (id);


--
-- Name: facts_transactions facts_transactions_school_id_unique_id_academic_year_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_transactions
    ADD CONSTRAINT facts_transactions_school_id_unique_id_academic_year_key UNIQUE (school_id, unique_id, academic_year);


--
-- Name: families families_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.families
    ADD CONSTRAINT families_pkey PRIMARY KEY (id);


--
-- Name: family_credits family_credits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_credits
    ADD CONSTRAINT family_credits_pkey PRIMARY KEY (id);


--
-- Name: family_tuition_enrollments family_tuition_enrollments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_pkey PRIMARY KEY (id);


--
-- Name: family_tuition_enrollments family_tuition_enrollments_school_id_family_id_student_id_a_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_school_id_family_id_student_id_a_key UNIQUE (school_id, family_id, student_id, academic_year);


--
-- Name: form_reminder_log form_reminder_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.form_reminder_log
    ADD CONSTRAINT form_reminder_log_pkey PRIMARY KEY (id);


--
-- Name: ghl_contact_field_values ghl_contact_field_values_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contact_field_values
    ADD CONSTRAINT ghl_contact_field_values_pkey PRIMARY KEY (school_id, ghl_contact_id, field_key);


--
-- Name: ghl_contact_tags ghl_contact_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contact_tags
    ADD CONSTRAINT ghl_contact_tags_pkey PRIMARY KEY (school_id, ghl_contact_id, tag);


--
-- Name: ghl_contacts ghl_contacts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contacts
    ADD CONSTRAINT ghl_contacts_pkey PRIMARY KEY (school_id, ghl_contact_id);


--
-- Name: ghl_document_completions ghl_document_completions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_document_completions
    ADD CONSTRAINT ghl_document_completions_pkey PRIMARY KEY (school_id, ghl_document_id);


--
-- Name: ghl_opportunities ghl_opportunities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_opportunities
    ADD CONSTRAINT ghl_opportunities_pkey PRIMARY KEY (id);


--
-- Name: ghl_opportunity_stage_changes ghl_opportunity_stage_changes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_opportunity_stage_changes
    ADD CONSTRAINT ghl_opportunity_stage_changes_pkey PRIMARY KEY (id);


--
-- Name: ghl_tag_changes ghl_tag_changes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_tag_changes
    ADD CONSTRAINT ghl_tag_changes_pkey PRIMARY KEY (id);


--
-- Name: ghl_webhook_log ghl_webhook_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_webhook_log
    ADD CONSTRAINT ghl_webhook_log_pkey PRIMARY KEY (id);


--
-- Name: invoice_line_items invoice_line_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_pkey PRIMARY KEY (id);


--
-- Name: invoices invoices_has_recipient; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.invoices
    ADD CONSTRAINT invoices_has_recipient CHECK (((family_id IS NOT NULL) OR (recipient_email IS NOT NULL))) NOT VALID;


--
-- Name: invoices invoices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (id);


--
-- Name: invoices invoices_school_id_invoice_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_school_id_invoice_number_key UNIQUE (school_id, invoice_number);


--
-- Name: onboarding_documents onboarding_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_documents
    ADD CONSTRAINT onboarding_documents_pkey PRIMARY KEY (id);


--
-- Name: onboarding_guides onboarding_guides_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_guides
    ADD CONSTRAINT onboarding_guides_pkey PRIMARY KEY (task_key);


--
-- Name: onboarding_task_state onboarding_task_state_onboarding_id_task_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_task_state
    ADD CONSTRAINT onboarding_task_state_onboarding_id_task_key_key UNIQUE (onboarding_id, task_key);


--
-- Name: onboarding_task_state onboarding_task_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_task_state
    ADD CONSTRAINT onboarding_task_state_pkey PRIMARY KEY (id);


--
-- Name: p2_tag_mirror_ledger p2_tag_mirror_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.p2_tag_mirror_ledger
    ADD CONSTRAINT p2_tag_mirror_ledger_pkey PRIMARY KEY (school_id, ghl_contact_id, tag);


--
-- Name: parent_magic_link_tokens parent_magic_link_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_magic_link_tokens
    ADD CONSTRAINT parent_magic_link_tokens_pkey PRIMARY KEY (id);


--
-- Name: parent_magic_link_tokens parent_magic_link_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_magic_link_tokens
    ADD CONSTRAINT parent_magic_link_tokens_token_key UNIQUE (token);


--
-- Name: parent_password_reset_tokens parent_password_reset_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_password_reset_tokens
    ADD CONSTRAINT parent_password_reset_tokens_pkey PRIMARY KEY (id);


--
-- Name: parent_password_reset_tokens parent_password_reset_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_password_reset_tokens
    ADD CONSTRAINT parent_password_reset_tokens_token_key UNIQUE (token);


--
-- Name: parent_portal_audit_log parent_portal_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_portal_audit_log
    ADD CONSTRAINT parent_portal_audit_log_pkey PRIMARY KEY (id);


--
-- Name: parent_sessions parent_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_sessions
    ADD CONSTRAINT parent_sessions_pkey PRIMARY KEY (id);


--
-- Name: parent_student_assignments parent_student_assignments_parent_id_student_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_student_assignments
    ADD CONSTRAINT parent_student_assignments_parent_id_student_id_key UNIQUE (parent_id, student_id);


--
-- Name: parent_student_assignments parent_student_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_student_assignments
    ADD CONSTRAINT parent_student_assignments_pkey PRIMARY KEY (id);


--
-- Name: parent_uploads parent_uploads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_pkey PRIMARY KEY (id);


--
-- Name: parents parents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parents
    ADD CONSTRAINT parents_pkey PRIMARY KEY (id);


--
-- Name: payment_accounts payment_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_accounts
    ADD CONSTRAINT payment_accounts_pkey PRIMARY KEY (id);


--
-- Name: payment_accounts payment_accounts_school_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_accounts
    ADD CONSTRAINT payment_accounts_school_id_key UNIQUE (school_id);


--
-- Name: payment_methods payment_methods_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_pkey PRIMARY KEY (id);


--
-- Name: payment_methods payment_methods_school_id_stripe_payment_method_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_school_id_stripe_payment_method_id_key UNIQUE (school_id, stripe_payment_method_id);


--
-- Name: payment_plans payment_plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_plans
    ADD CONSTRAINT payment_plans_pkey PRIMARY KEY (id);


--
-- Name: payment_plans payment_plans_school_id_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_plans
    ADD CONSTRAINT payment_plans_school_id_slug_key UNIQUE (school_id, slug);


--
-- Name: payments payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);


--
-- Name: payments payments_stripe_payment_intent_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_stripe_payment_intent_id_key UNIQUE (stripe_payment_intent_id);


--
-- Name: pickup_person_students pickup_person_students_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_person_students
    ADD CONSTRAINT pickup_person_students_pkey PRIMARY KEY (id);


--
-- Name: pickup_person_students pickup_person_students_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_person_students
    ADD CONSTRAINT pickup_person_students_unique UNIQUE (pickup_person_id, student_id);


--
-- Name: pickup_persons pickup_persons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_persons
    ADD CONSTRAINT pickup_persons_pkey PRIMARY KEY (id);


--
-- Name: pickup_pin_attempts pickup_pin_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_pin_attempts
    ADD CONSTRAINT pickup_pin_attempts_pkey PRIMARY KEY (id);


--
-- Name: portal_form_definitions portal_form_definitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_definitions
    ADD CONSTRAINT portal_form_definitions_pkey PRIMARY KEY (id);


--
-- Name: portal_form_definitions portal_form_definitions_school_id_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_definitions
    ADD CONSTRAINT portal_form_definitions_school_id_slug_key UNIQUE (school_id, slug);


--
-- Name: portal_form_dismissals portal_form_dismissals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_dismissals
    ADD CONSTRAINT portal_form_dismissals_pkey PRIMARY KEY (id);


--
-- Name: portal_form_pdf_templates portal_form_pdf_templates_form_definition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_pdf_templates
    ADD CONSTRAINT portal_form_pdf_templates_form_definition_id_key UNIQUE (form_definition_id);


--
-- Name: portal_form_pdf_templates portal_form_pdf_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_pdf_templates
    ADD CONSTRAINT portal_form_pdf_templates_pkey PRIMARY KEY (id);


--
-- Name: portal_form_submission_files portal_form_submission_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submission_files
    ADD CONSTRAINT portal_form_submission_files_pkey PRIMARY KEY (id);


--
-- Name: portal_form_submissions portal_form_submissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_pkey PRIMARY KEY (id);


--
-- Name: portal_form_views portal_form_views_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_views
    ADD CONSTRAINT portal_form_views_pkey PRIMARY KEY (id);


--
-- Name: portal_form_views portal_form_views_school_id_parent_id_form_definition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_views
    ADD CONSTRAINT portal_form_views_school_id_parent_id_form_definition_id_key UNIQUE (school_id, parent_id, form_definition_id);


--
-- Name: portal_migration_flags portal_migration_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_pkey PRIMARY KEY (id);


--
-- Name: portal_notification_recipients portal_notification_recipients_notification_id_parent_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_notification_recipients
    ADD CONSTRAINT portal_notification_recipients_notification_id_parent_id_key UNIQUE (notification_id, parent_id);


--
-- Name: portal_notification_recipients portal_notification_recipients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_notification_recipients
    ADD CONSTRAINT portal_notification_recipients_pkey PRIMARY KEY (id);


--
-- Name: portal_notifications portal_notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_notifications
    ADD CONSTRAINT portal_notifications_pkey PRIMARY KEY (id);


--
-- Name: product_purchases product_purchases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_purchases
    ADD CONSTRAINT product_purchases_pkey PRIMARY KEY (id);


--
-- Name: school_branding school_branding_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_branding
    ADD CONSTRAINT school_branding_pkey PRIMARY KEY (school_id);


--
-- Name: school_dashboards school_dashboards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_dashboards
    ADD CONSTRAINT school_dashboards_pkey PRIMARY KEY (id);


--
-- Name: school_dashboards school_dashboards_school_id_dashboard_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_dashboards
    ADD CONSTRAINT school_dashboards_school_id_dashboard_slug_key UNIQUE (school_id, dashboard_slug);


--
-- Name: school_document_categories school_document_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_document_categories
    ADD CONSTRAINT school_document_categories_pkey PRIMARY KEY (id);


--
-- Name: school_document_categories school_document_categories_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_document_categories
    ADD CONSTRAINT school_document_categories_unique UNIQUE (school_id, key);


--
-- Name: school_documents school_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_documents
    ADD CONSTRAINT school_documents_pkey PRIMARY KEY (id);


--
-- Name: school_facts_import_mappings school_facts_import_mappings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_facts_import_mappings
    ADD CONSTRAINT school_facts_import_mappings_pkey PRIMARY KEY (school_id);


--
-- Name: school_facts_imports school_facts_imports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_facts_imports
    ADD CONSTRAINT school_facts_imports_pkey PRIMARY KEY (id);


--
-- Name: school_field_catalog school_field_catalog_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_field_catalog
    ADD CONSTRAINT school_field_catalog_pkey PRIMARY KEY (id);


--
-- Name: school_field_catalog school_field_catalog_school_id_field_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_field_catalog
    ADD CONSTRAINT school_field_catalog_school_id_field_key_key UNIQUE (school_id, field_key);


--
-- Name: school_field_schemas school_field_schemas_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_field_schemas
    ADD CONSTRAINT school_field_schemas_pkey PRIMARY KEY (school_id);


--
-- Name: school_filter_catalog school_filter_catalog_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_filter_catalog
    ADD CONSTRAINT school_filter_catalog_pkey PRIMARY KEY (school_id, attr_key);


--
-- Name: school_financial_aid_settings school_financial_aid_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_financial_aid_settings
    ADD CONSTRAINT school_financial_aid_settings_pkey PRIMARY KEY (id);


--
-- Name: school_financial_aid_settings school_financial_aid_settings_school; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_financial_aid_settings
    ADD CONSTRAINT school_financial_aid_settings_school UNIQUE (school_id);


--
-- Name: school_forms school_forms_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_forms
    ADD CONSTRAINT school_forms_pkey PRIMARY KEY (id);


--
-- Name: school_menu_assets school_menu_assets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_assets
    ADD CONSTRAINT school_menu_assets_pkey PRIMARY KEY (id);


--
-- Name: school_menu_assets school_menu_assets_school_slot; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_assets
    ADD CONSTRAINT school_menu_assets_school_slot UNIQUE (school_id, slot);


--
-- Name: school_menu_editors school_menu_editors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_editors
    ADD CONSTRAINT school_menu_editors_pkey PRIMARY KEY (id);


--
-- Name: school_menu_editors school_menu_editors_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_editors
    ADD CONSTRAINT school_menu_editors_unique UNIQUE (school_id, email);


--
-- Name: school_onboarding school_onboarding_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_onboarding
    ADD CONSTRAINT school_onboarding_pkey PRIMARY KEY (id);


--
-- Name: school_payment_config school_payment_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_payment_config
    ADD CONSTRAINT school_payment_config_pkey PRIMARY KEY (school_id);


--
-- Name: school_products school_products_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_products
    ADD CONSTRAINT school_products_pkey PRIMARY KEY (id);


--
-- Name: school_products school_products_school_id_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_products
    ADD CONSTRAINT school_products_school_id_slug_key UNIQUE (school_id, slug);


--
-- Name: school_shared_documents school_shared_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_shared_documents
    ADD CONSTRAINT school_shared_documents_pkey PRIMARY KEY (id);


--
-- Name: school_staff_directory school_staff_directory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_staff_directory
    ADD CONSTRAINT school_staff_directory_pkey PRIMARY KEY (id);


--
-- Name: school_staff school_staff_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_staff
    ADD CONSTRAINT school_staff_pkey PRIMARY KEY (id);


--
-- Name: school_tag_catalog school_tag_catalog_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_tag_catalog
    ADD CONSTRAINT school_tag_catalog_pkey PRIMARY KEY (id);


--
-- Name: school_tag_catalog school_tag_catalog_school_id_tag_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_tag_catalog
    ADD CONSTRAINT school_tag_catalog_school_id_tag_key UNIQUE (school_id, tag);


--
-- Name: schools schools_ghl_location_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schools
    ADD CONSTRAINT schools_ghl_location_id_key UNIQUE (ghl_location_id);


--
-- Name: schools schools_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schools
    ADD CONSTRAINT schools_pkey PRIMARY KEY (id);


--
-- Name: staff_login_tokens staff_login_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_login_tokens
    ADD CONSTRAINT staff_login_tokens_pkey PRIMARY KEY (token);


--
-- Name: stripe_webhook_log stripe_webhook_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_webhook_log
    ADD CONSTRAINT stripe_webhook_log_pkey PRIMARY KEY (event_id);


--
-- Name: student_documents student_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_documents
    ADD CONSTRAINT student_documents_pkey PRIMARY KEY (id);


--
-- Name: student_health_profiles student_health_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_health_profiles
    ADD CONSTRAINT student_health_profiles_pkey PRIMARY KEY (id);


--
-- Name: student_health_profiles student_health_profiles_school_id_student_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_health_profiles
    ADD CONSTRAINT student_health_profiles_school_id_student_id_key UNIQUE (school_id, student_id);


--
-- Name: student_immunization_doses student_immunization_doses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_doses
    ADD CONSTRAINT student_immunization_doses_pkey PRIMARY KEY (id);


--
-- Name: student_immunization_doses student_immunization_doses_student_id_vaccine_code_dose_num_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_doses
    ADD CONSTRAINT student_immunization_doses_student_id_vaccine_code_dose_num_key UNIQUE (student_id, vaccine_code, dose_number);


--
-- Name: student_immunization_profile student_immunization_profile_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_profile
    ADD CONSTRAINT student_immunization_profile_pkey PRIMARY KEY (id);


--
-- Name: student_immunization_profile student_immunization_profile_school_id_student_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_profile
    ADD CONSTRAINT student_immunization_profile_school_id_student_id_key UNIQUE (school_id, student_id);


--
-- Name: student_notes student_notes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_notes
    ADD CONSTRAINT student_notes_pkey PRIMARY KEY (id);


--
-- Name: student_pickup_restrictions student_pickup_restrictions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_pickup_restrictions
    ADD CONSTRAINT student_pickup_restrictions_pkey PRIMARY KEY (id);


--
-- Name: student_vaccine_flags student_vaccine_flags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_vaccine_flags
    ADD CONSTRAINT student_vaccine_flags_pkey PRIMARY KEY (id);


--
-- Name: student_vaccine_flags student_vaccine_flags_student_id_vaccine_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_vaccine_flags
    ADD CONSTRAINT student_vaccine_flags_student_id_vaccine_code_key UNIQUE (student_id, vaccine_code);


--
-- Name: students students_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_pkey PRIMARY KEY (id);


--
-- Name: sync_attention sync_attention_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_attention
    ADD CONSTRAINT sync_attention_pkey PRIMARY KEY (school_id, item_key);


--
-- Name: sync_health sync_health_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_health
    ADD CONSTRAINT sync_health_pkey PRIMARY KEY (school_id);


--
-- Name: tuition_grids tuition_grids_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tuition_grids
    ADD CONSTRAINT tuition_grids_pkey PRIMARY KEY (id);


--
-- Name: tuition_grids tuition_grids_school_id_academic_year_program_grade_level_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tuition_grids
    ADD CONSTRAINT tuition_grids_school_id_academic_year_program_grade_level_key UNIQUE (school_id, academic_year, program, grade_level);


--
-- Name: votel_form_assignments votel_form_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_assignments
    ADD CONSTRAINT votel_form_assignments_pkey PRIMARY KEY (id);


--
-- Name: votel_form_imports votel_form_imports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_imports
    ADD CONSTRAINT votel_form_imports_pkey PRIMARY KEY (id);


--
-- Name: votel_form_imports votel_form_imports_school_id_votel_form_id_version_schema_h_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_imports
    ADD CONSTRAINT votel_form_imports_school_id_votel_form_id_version_schema_h_key UNIQUE (school_id, votel_form_id, version, schema_hash);


--
-- Name: votel_forms votel_forms_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_forms
    ADD CONSTRAINT votel_forms_pkey PRIMARY KEY (id);


--
-- Name: votel_forms votel_forms_school_id_votel_form_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_forms
    ADD CONSTRAINT votel_forms_school_id_votel_form_id_key UNIQUE (school_id, votel_form_id);


--
-- Name: votel_parent_contacts votel_parent_contacts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_parent_contacts
    ADD CONSTRAINT votel_parent_contacts_pkey PRIMARY KEY (parent_id);


--
-- Name: votel_school_accounts votel_school_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_school_accounts
    ADD CONSTRAINT votel_school_accounts_pkey PRIMARY KEY (school_id);


--
-- Name: votel_student_slots votel_student_slots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_student_slots
    ADD CONSTRAINT votel_student_slots_pkey PRIMARY KEY (student_id);


--
-- Name: votel_submission_files votel_submission_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submission_files
    ADD CONSTRAINT votel_submission_files_pkey PRIMARY KEY (id);


--
-- Name: votel_submissions votel_submissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_pkey PRIMARY KEY (id);


--
-- Name: website_documents website_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_documents
    ADD CONSTRAINT website_documents_pkey PRIMARY KEY (id);


--
-- Name: website_enquiries website_enquiries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_enquiries
    ADD CONSTRAINT website_enquiries_pkey PRIMARY KEY (id);


--
-- Name: website_gallery_albums website_gallery_albums_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_albums
    ADD CONSTRAINT website_gallery_albums_pkey PRIMARY KEY (id);


--
-- Name: website_gallery_albums website_gallery_albums_school_id_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_albums
    ADD CONSTRAINT website_gallery_albums_school_id_slug_key UNIQUE (school_id, slug);


--
-- Name: website_gallery_photos website_gallery_photos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_photos
    ADD CONSTRAINT website_gallery_photos_pkey PRIMARY KEY (id);


--
-- Name: widget_fetch_log widget_fetch_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_fetch_log
    ADD CONSTRAINT widget_fetch_log_pkey PRIMARY KEY (id);


--
-- Name: credit_applications_invoice_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX credit_applications_invoice_idx ON public.credit_applications USING btree (invoice_id);


--
-- Name: csv_migrations_school_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX csv_migrations_school_idx ON public.csv_migrations USING btree (school_id, created_at DESC);


--
-- Name: fa_applications_responses_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fa_applications_responses_gin ON public.fa_applications USING gin (responses);


--
-- Name: family_credits_family_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX family_credits_family_idx ON public.family_credits USING btree (school_id, family_id) WHERE (remaining_cents > 0);


--
-- Name: form_reminder_log_family_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX form_reminder_log_family_idx ON public.form_reminder_log USING btree (school_id, family_id, sent_at DESC);


--
-- Name: ghl_cfv_school_field_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ghl_cfv_school_field_idx ON public.ghl_contact_field_values USING btree (school_id, field_key);


--
-- Name: ghl_contact_tags_contact_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ghl_contact_tags_contact_idx ON public.ghl_contact_tags USING btree (ghl_contact_id);


--
-- Name: ghl_contact_tags_school_tag_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ghl_contact_tags_school_tag_idx ON public.ghl_contact_tags USING btree (school_id, lower(tag));


--
-- Name: ghl_opportunities_school_contact_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ghl_opportunities_school_contact_idx ON public.ghl_opportunities USING btree (school_id, ghl_contact_id);


--
-- Name: ghl_opportunities_school_stage_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ghl_opportunities_school_stage_idx ON public.ghl_opportunities USING btree (school_id, pipeline_id, stage_name);


--
-- Name: idx_attendance_events_school_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_attendance_events_school_date ON public.attendance_events USING btree (school_id, performed_at DESC);


--
-- Name: idx_attendance_events_student_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_attendance_events_student_date ON public.attendance_events USING btree (student_id, performed_at DESC);


--
-- Name: idx_attendance_signatures_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_attendance_signatures_school ON public.attendance_signatures USING btree (school_id);


--
-- Name: idx_audit_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_parent ON public.parent_portal_audit_log USING btree (parent_id, created_at DESC);


--
-- Name: idx_audit_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_audit_school ON public.parent_portal_audit_log USING btree (school_id, created_at DESC);


--
-- Name: idx_daily_attendance_school_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_daily_attendance_school_date ON public.daily_attendance USING btree (school_id, date);


--
-- Name: idx_discount_apps_family_policy; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discount_apps_family_policy ON public.discount_applications USING btree (family_id, discount_policy_id);


--
-- Name: idx_discount_apps_invoice; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discount_apps_invoice ON public.discount_applications USING btree (invoice_id);


--
-- Name: idx_discount_policies_kind; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discount_policies_kind ON public.discount_policies USING btree (school_id, kind, is_active);


--
-- Name: idx_discount_policies_school_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_discount_policies_school_active ON public.discount_policies USING btree (school_id, is_active) WHERE (is_active = true);


--
-- Name: idx_donor_tags_donor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_donor_tags_donor ON public.donor_tags USING btree (school_id, dp_donor_id);


--
-- Name: idx_donor_tags_school_tag; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_donor_tags_school_tag ON public.donor_tags USING btree (school_id, tag);


--
-- Name: idx_dp_donors_email_lower; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_donors_email_lower ON public.dp_donors USING btree (school_id, email_lower) WHERE ((email_lower IS NOT NULL) AND (email_lower <> ''::text));


--
-- Name: idx_dp_donors_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_donors_family ON public.dp_donors USING btree (matched_family_id) WHERE (matched_family_id IS NOT NULL);


--
-- Name: idx_dp_donors_ghl_contact; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_donors_ghl_contact ON public.dp_donors USING btree (school_id, ghl_contact_id) WHERE (ghl_contact_id IS NOT NULL);


--
-- Name: idx_dp_donors_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_donors_school ON public.dp_donors USING btree (school_id);


--
-- Name: idx_dp_donors_school_segment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_donors_school_segment ON public.dp_donors USING btree (school_id, inferred_segment);


--
-- Name: idx_dp_gifts_donor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_gifts_donor ON public.dp_gifts USING btree (school_id, dp_donor_id);


--
-- Name: idx_dp_gifts_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_gifts_school ON public.dp_gifts USING btree (school_id);


--
-- Name: idx_dp_gifts_school_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_gifts_school_date ON public.dp_gifts USING btree (school_id, gift_date);


--
-- Name: idx_dp_gifts_solicit_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_gifts_solicit_code ON public.dp_gifts USING btree (school_id, solicit_code) WHERE (solicit_code IS NOT NULL);


--
-- Name: idx_dp_gifts_sub_solicit_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dp_gifts_sub_solicit_code ON public.dp_gifts USING btree (school_id, sub_solicit_code) WHERE (sub_solicit_code IS NOT NULL);


--
-- Name: idx_ebs_enrollment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ebs_enrollment ON public.enrollment_billing_shares USING btree (enrollment_id);


--
-- Name: idx_ebs_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ebs_parent ON public.enrollment_billing_shares USING btree (parent_id);


--
-- Name: idx_ebs_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ebs_school ON public.enrollment_billing_shares USING btree (school_id);


--
-- Name: idx_enrollment_invites_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_enrollment_invites_family ON public.enrollment_invites USING btree (family_id, created_at DESC);


--
-- Name: idx_enrollment_invites_school_form; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_enrollment_invites_school_form ON public.enrollment_invites USING btree (school_id, form_definition_id, created_at DESC);


--
-- Name: idx_enrollment_invites_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_enrollment_invites_token ON public.enrollment_invites USING btree (token) WHERE (consumed_at IS NULL);


--
-- Name: idx_enrollments_schedule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_enrollments_schedule ON public.enrollments USING btree (school_id, schedule) WHERE (schedule IS NOT NULL);


--
-- Name: idx_fa_app_students_app; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fa_app_students_app ON public.fa_application_students USING btree (application_id);


--
-- Name: idx_fa_app_students_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fa_app_students_student ON public.fa_application_students USING btree (student_id);


--
-- Name: idx_fa_apps_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fa_apps_family ON public.fa_applications USING btree (family_id);


--
-- Name: idx_fa_apps_school_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fa_apps_school_status ON public.fa_applications USING btree (school_id, status);


--
-- Name: idx_fa_files_application; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fa_files_application ON public.fa_application_files USING btree (application_id);


--
-- Name: idx_facts_balances_school_term; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_balances_school_term ON public.facts_balances USING btree (school_id, term);


--
-- Name: idx_facts_balances_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_balances_student ON public.facts_balances USING btree (matched_student_id) WHERE (matched_student_id IS NOT NULL);


--
-- Name: idx_facts_balances_unmatched; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_balances_unmatched ON public.facts_balances USING btree (school_id) WHERE (matched_student_id IS NULL);


--
-- Name: idx_facts_customers_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_customers_family ON public.facts_customers USING btree (matched_family_id);


--
-- Name: idx_facts_customers_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_customers_school ON public.facts_customers USING btree (school_id);


--
-- Name: idx_facts_ledger_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_ledger_account ON public.facts_account_ledger USING btree (school_id, academic_year, account_key);


--
-- Name: idx_facts_ledger_school_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_ledger_school_student ON public.facts_account_ledger USING btree (school_id, student_id);


--
-- Name: idx_facts_students_match; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_students_match ON public.facts_students USING btree (matched_student_id);


--
-- Name: idx_facts_students_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_students_school ON public.facts_students USING btree (school_id);


--
-- Name: idx_facts_tx_school_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_facts_tx_school_student ON public.facts_transactions USING btree (school_id, student_id);


--
-- Name: idx_field_catalog_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_field_catalog_school ON public.school_field_catalog USING btree (school_id);


--
-- Name: idx_ftenroll_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ftenroll_family ON public.family_tuition_enrollments USING btree (family_id, academic_year);


--
-- Name: idx_ftenroll_school_year; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ftenroll_school_year ON public.family_tuition_enrollments USING btree (school_id, academic_year, status);


--
-- Name: idx_ghl_opp_stage_changes_contact; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ghl_opp_stage_changes_contact ON public.ghl_opportunity_stage_changes USING btree (school_id, ghl_contact_id, seen_at);


--
-- Name: idx_ghl_tag_changes_contact; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ghl_tag_changes_contact ON public.ghl_tag_changes USING btree (school_id, ghl_contact_id, seen_at DESC);


--
-- Name: idx_ghl_tag_changes_tag; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ghl_tag_changes_tag ON public.ghl_tag_changes USING btree (school_id, tag, seen_at DESC);


--
-- Name: idx_ghl_webhook_log_school_received; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ghl_webhook_log_school_received ON public.ghl_webhook_log USING btree (school_id, received_at DESC);


--
-- Name: idx_ghl_webhook_log_status_received; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ghl_webhook_log_status_received ON public.ghl_webhook_log USING btree (status, received_at DESC);


--
-- Name: idx_imm_doses_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_imm_doses_school ON public.student_immunization_doses USING btree (school_id);


--
-- Name: idx_imm_doses_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_imm_doses_student ON public.student_immunization_doses USING btree (student_id);


--
-- Name: idx_imm_flags_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_imm_flags_student ON public.student_vaccine_flags USING btree (student_id);


--
-- Name: idx_imm_profile_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_imm_profile_student ON public.student_immunization_profile USING btree (student_id);


--
-- Name: idx_invoice_line_items_invoice; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoice_line_items_invoice ON public.invoice_line_items USING btree (invoice_id, "position");


--
-- Name: idx_invoices_autopay_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoices_autopay_due ON public.invoices USING btree (school_id, autopay_enabled, autopay_charge_on) WHERE ((autopay_enabled = true) AND (status = ANY (ARRAY['open'::text, 'partially_paid'::text])));


--
-- Name: idx_invoices_autopay_retry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoices_autopay_retry ON public.invoices USING btree (next_retry_at) WHERE ((next_retry_at IS NOT NULL) AND (status = ANY (ARRAY['open'::text, 'partially_paid'::text])));


--
-- Name: idx_invoices_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoices_due ON public.invoices USING btree (school_id, status, due_at) WHERE (status = 'open'::text);


--
-- Name: idx_invoices_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoices_family ON public.invoices USING btree (school_id, family_id, status);


--
-- Name: idx_invoices_responsible_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_invoices_responsible_parent ON public.invoices USING btree (responsible_parent_id);


--
-- Name: idx_magic_link_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_magic_link_email ON public.parent_magic_link_tokens USING btree (email);


--
-- Name: idx_magic_link_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_magic_link_expires ON public.parent_magic_link_tokens USING btree (expires_at) WHERE (consumed_at IS NULL);


--
-- Name: idx_onboarding_documents_onboarding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_documents_onboarding ON public.onboarding_documents USING btree (onboarding_id, task_key, status);


--
-- Name: idx_onboarding_task_state_onboarding; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_task_state_onboarding ON public.onboarding_task_state USING btree (onboarding_id, task_key);


--
-- Name: idx_parent_sessions_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parent_sessions_parent ON public.parent_sessions USING btree (parent_id);


--
-- Name: idx_parent_uploads_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parent_uploads_family ON public.parent_uploads USING btree (family_id, uploaded_at DESC);


--
-- Name: idx_parent_uploads_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parent_uploads_school ON public.parent_uploads USING btree (school_id, uploaded_at DESC);


--
-- Name: idx_parent_uploads_unsynced; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parent_uploads_unsynced ON public.parent_uploads USING btree (school_id, uploaded_at DESC) WHERE (ghl_synced_at IS NULL);


--
-- Name: idx_parents_email_lower_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parents_email_lower_active ON public.parents USING btree (lower(email)) WHERE ((status = 'active'::text) AND (email IS NOT NULL));


--
-- Name: idx_parents_portal_invited; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_parents_portal_invited ON public.parents USING btree (family_id) WHERE (portal_invited_at IS NOT NULL);


--
-- Name: idx_payment_accounts_stripe; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payment_accounts_stripe ON public.payment_accounts USING btree (stripe_account_id);


--
-- Name: idx_payment_methods_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payment_methods_family ON public.payment_methods USING btree (family_id, active, is_default DESC);


--
-- Name: idx_payment_plans_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payment_plans_school ON public.payment_plans USING btree (school_id, is_active, "position");


--
-- Name: idx_payments_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payments_family ON public.payments USING btree (family_id, created_at DESC);


--
-- Name: idx_payments_invoice; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_payments_invoice ON public.payments USING btree (invoice_id, status);


--
-- Name: idx_pfpt_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pfpt_school ON public.portal_form_pdf_templates USING btree (school_id);


--
-- Name: idx_pfs_cosign_token; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_pfs_cosign_token ON public.portal_form_submissions USING btree (cosign_token) WHERE (cosign_token IS NOT NULL);


--
-- Name: idx_pickup_persons_added_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pickup_persons_added_by ON public.pickup_persons USING btree (added_by_parent_id) WHERE (active = true);


--
-- Name: idx_pickup_persons_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pickup_persons_school ON public.pickup_persons USING btree (school_id);


--
-- Name: idx_pickup_persons_with_pin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pickup_persons_with_pin ON public.pickup_persons USING btree (school_id) WHERE ((pin_hash IS NOT NULL) AND (active = true));


--
-- Name: idx_pickup_restrictions_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pickup_restrictions_school ON public.student_pickup_restrictions USING btree (school_id, active);


--
-- Name: idx_pickup_restrictions_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pickup_restrictions_student ON public.student_pickup_restrictions USING btree (student_id, active);


--
-- Name: idx_pin_attempts_ip_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pin_attempts_ip_recent ON public.pickup_pin_attempts USING btree (ip_address, attempted_at DESC);


--
-- Name: idx_pin_attempts_school_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pin_attempts_school_time ON public.pickup_pin_attempts USING btree (school_id, attempted_at DESC);


--
-- Name: idx_pnr_notification; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pnr_notification ON public.portal_notification_recipients USING btree (notification_id);


--
-- Name: idx_pnr_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pnr_parent ON public.portal_notification_recipients USING btree (school_id, parent_id, read_at);


--
-- Name: idx_portal_form_defs_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_defs_school ON public.portal_form_definitions USING btree (school_id, is_active, category);


--
-- Name: idx_portal_form_sub_files_sub; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_sub_files_sub ON public.portal_form_submission_files USING btree (submission_id);


--
-- Name: idx_portal_form_submissions_invoice; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_submissions_invoice ON public.portal_form_submissions USING btree (invoice_id) WHERE (invoice_id IS NOT NULL);


--
-- Name: idx_portal_form_submissions_is_test; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_submissions_is_test ON public.portal_form_submissions USING btree (form_definition_id, is_test);


--
-- Name: idx_portal_form_submissions_staff_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_submissions_staff_queue ON public.portal_form_submissions USING btree (school_id, resolved_status, submitted_at DESC) WHERE (submitter_email IS NOT NULL);


--
-- Name: idx_portal_form_submissions_submitter; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_submissions_submitter ON public.portal_form_submissions USING btree (school_id, submitter_email, submitted_at DESC) WHERE (submitter_email IS NOT NULL);


--
-- Name: idx_portal_form_subs_completion; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_subs_completion ON public.portal_form_submissions USING btree (school_id, form_definition_id, academic_year, student_id) WHERE (status = ANY (ARRAY['submitted'::text, 'paid'::text]));


--
-- Name: idx_portal_form_subs_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_subs_family ON public.portal_form_submissions USING btree (family_id, academic_year);


--
-- Name: idx_portal_form_subs_form; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_subs_form ON public.portal_form_submissions USING btree (form_definition_id, student_id);


--
-- Name: idx_portal_form_subs_parent_submission; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_subs_parent_submission ON public.portal_form_submissions USING btree (parent_submission_id) WHERE (parent_submission_id IS NOT NULL);


--
-- Name: idx_portal_form_subs_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_form_subs_school ON public.portal_form_submissions USING btree (school_id, submitted_at DESC);


--
-- Name: idx_portal_migration_flags_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_migration_flags_family ON public.portal_migration_flags USING btree (school_id, family_id, status);


--
-- Name: idx_portal_migration_flags_form; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_migration_flags_form ON public.portal_migration_flags USING btree (school_id, form_definition_id, status);


--
-- Name: idx_portal_notifications_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_portal_notifications_school ON public.portal_notifications USING btree (school_id, created_at DESC);


--
-- Name: idx_pprt_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pprt_parent ON public.parent_password_reset_tokens USING btree (parent_id);


--
-- Name: idx_school_dashboards_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_dashboards_enabled ON public.school_dashboards USING btree (school_id, is_enabled);


--
-- Name: idx_school_dashboards_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_dashboards_school ON public.school_dashboards USING btree (school_id);


--
-- Name: idx_school_documents_school_active_pos; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_documents_school_active_pos ON public.school_documents USING btree (school_id, is_active, category, "position", title);


--
-- Name: idx_school_forms_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_forms_school ON public.school_forms USING btree (school_id, "position") WHERE (is_active = true);


--
-- Name: idx_school_onboarding_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_onboarding_school ON public.school_onboarding USING btree (school_id);


--
-- Name: idx_school_onboarding_stage; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_onboarding_stage ON public.school_onboarding USING btree (stage);


--
-- Name: idx_school_shared_docs; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_school_shared_docs ON public.school_shared_documents USING btree (school_id, is_active, uploaded_at DESC);


--
-- Name: idx_stripe_webhook_log_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_account ON public.stripe_webhook_log USING btree (stripe_account_id);


--
-- Name: idx_stripe_webhook_log_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_event_type ON public.stripe_webhook_log USING btree (event_type);


--
-- Name: idx_stripe_webhook_log_received_desc; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_received_desc ON public.stripe_webhook_log USING btree (received_at DESC);


--
-- Name: idx_stripe_webhook_log_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_school ON public.stripe_webhook_log USING btree (school_id);


--
-- Name: idx_stripe_webhook_log_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_status ON public.stripe_webhook_log USING btree (status);


--
-- Name: idx_stripe_webhook_log_type_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stripe_webhook_log_type_time ON public.stripe_webhook_log USING btree (event_type, processed_at DESC);


--
-- Name: idx_student_docs_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_docs_category ON public.student_documents USING btree (school_id, category) WHERE (category IS NOT NULL);


--
-- Name: idx_student_docs_expiring; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_docs_expiring ON public.student_documents USING btree (school_id, expires_at) WHERE (expires_at IS NOT NULL);


--
-- Name: idx_student_docs_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_docs_school ON public.student_documents USING btree (school_id, uploaded_at DESC);


--
-- Name: idx_student_docs_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_docs_student ON public.student_documents USING btree (student_id, uploaded_at DESC);


--
-- Name: idx_student_health_profiles_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_health_profiles_school ON public.student_health_profiles USING btree (school_id);


--
-- Name: idx_student_notes_feed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_student_notes_feed ON public.student_notes USING btree (school_id, student_id, created_at DESC);


--
-- Name: idx_sync_attention_open; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sync_attention_open ON public.sync_attention USING btree (school_id) WHERE (resolved_at IS NULL);


--
-- Name: idx_tag_catalog_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tag_catalog_school ON public.school_tag_catalog USING btree (school_id);


--
-- Name: idx_tuition_grids_school_year; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tuition_grids_school_year ON public.tuition_grids USING btree (school_id, academic_year, is_active);


--
-- Name: idx_votel_assign_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_assign_family ON public.votel_form_assignments USING btree (family_id) WHERE (family_id IS NOT NULL);


--
-- Name: idx_votel_assign_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_assign_school ON public.votel_form_assignments USING btree (school_id, status);


--
-- Name: idx_votel_imports_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_imports_lookup ON public.votel_form_imports USING btree (school_id, votel_form_id, version) WHERE (status = 'approved'::text);


--
-- Name: idx_votel_parent_contacts_contact; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_parent_contacts_contact ON public.votel_parent_contacts USING btree (votel_contact_id);


--
-- Name: idx_votel_sub_files_sub; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_sub_files_sub ON public.votel_submission_files USING btree (submission_id);


--
-- Name: idx_votel_submissions_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_submissions_due ON public.votel_submissions USING btree (next_attempt_at) WHERE (sync_status = ANY (ARRAY['pending'::text, 'failed'::text]));


--
-- Name: idx_votel_submissions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_votel_submissions_status ON public.votel_submissions USING btree (school_id, sync_status);


--
-- Name: idx_website_documents_feed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_website_documents_feed ON public.website_documents USING btree (school_id, section, period_month DESC, "position");


--
-- Name: idx_website_enquiries_event; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_website_enquiries_event ON public.website_enquiries USING btree (school_id, ((details ->> 'event'::text))) WHERE (intent = 'open-house'::text);


--
-- Name: idx_website_enquiries_ip; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_website_enquiries_ip ON public.website_enquiries USING btree (source_ip, created_at DESC);


--
-- Name: idx_website_enquiries_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_website_enquiries_school ON public.website_enquiries USING btree (school_id, created_at DESC);


--
-- Name: idx_website_enquiries_undelivered; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_website_enquiries_undelivered ON public.website_enquiries USING btree (school_id, created_at DESC) WHERE (ghl_contact_id IS NULL);


--
-- Name: idx_wg_albums_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wg_albums_school ON public.website_gallery_albums USING btree (school_id, "position", created_at);


--
-- Name: idx_wg_photos_album; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wg_photos_album ON public.website_gallery_photos USING btree (album_id, "position", created_at);


--
-- Name: idx_widget_fetch_log_school_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_widget_fetch_log_school_time ON public.widget_fetch_log USING btree (school_id, fetched_at DESC);


--
-- Name: parent_student_assignments_by_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX parent_student_assignments_by_parent ON public.parent_student_assignments USING btree (parent_id);


--
-- Name: parent_student_assignments_by_student; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX parent_student_assignments_by_student ON public.parent_student_assignments USING btree (student_id);


--
-- Name: parent_student_assignments_one_primary_per_student; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX parent_student_assignments_one_primary_per_student ON public.parent_student_assignments USING btree (student_id) WHERE (is_primary_for_student = true);


--
-- Name: parents_pin_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX parents_pin_lookup_idx ON public.parents USING btree (school_id, pin_lookup) WHERE (pin_lookup IS NOT NULL);


--
-- Name: pickup_person_students_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pickup_person_students_person_idx ON public.pickup_person_students USING btree (pickup_person_id);


--
-- Name: pickup_person_students_student_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pickup_person_students_student_idx ON public.pickup_person_students USING btree (student_id);


--
-- Name: pickup_persons_family_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pickup_persons_family_idx ON public.pickup_persons USING btree (family_id);


--
-- Name: pickup_persons_no_dupes_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX pickup_persons_no_dupes_active ON public.pickup_persons USING btree (school_id, family_id, added_by_parent_id, lower(name)) WHERE (active = true);


--
-- Name: pickup_persons_pin_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pickup_persons_pin_lookup_idx ON public.pickup_persons USING btree (school_id, pin_lookup) WHERE (pin_lookup IS NOT NULL);


--
-- Name: portal_form_dismissals_family_form; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX portal_form_dismissals_family_form ON public.portal_form_dismissals USING btree (family_id, form_definition_id);


--
-- Name: portal_form_views_family_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX portal_form_views_family_idx ON public.portal_form_views USING btree (school_id, family_id);


--
-- Name: portal_form_views_form_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX portal_form_views_form_idx ON public.portal_form_views USING btree (school_id, form_definition_id);


--
-- Name: product_purchases_by_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_email ON public.product_purchases USING btree (school_id, lower(purchaser_email));


--
-- Name: product_purchases_by_family; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_family ON public.product_purchases USING btree (family_id) WHERE (family_id IS NOT NULL);


--
-- Name: product_purchases_by_product; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_product ON public.product_purchases USING btree (product_id, created_at DESC);


--
-- Name: product_purchases_by_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_school ON public.product_purchases USING btree (school_id, created_at DESC);


--
-- Name: product_purchases_by_stripe_pi; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_stripe_pi ON public.product_purchases USING btree (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL);


--
-- Name: product_purchases_by_stripe_sub; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX product_purchases_by_stripe_sub ON public.product_purchases USING btree (stripe_subscription_id) WHERE (stripe_subscription_id IS NOT NULL);


--
-- Name: school_branding_custom_host_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX school_branding_custom_host_idx ON public.school_branding USING btree (lower(custom_host)) WHERE (custom_host IS NOT NULL);


--
-- Name: school_document_categories_school_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_document_categories_school_idx ON public.school_document_categories USING btree (school_id);


--
-- Name: school_facts_imports_by_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_facts_imports_by_school ON public.school_facts_imports USING btree (school_id, created_at DESC);


--
-- Name: school_filter_catalog_school_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_filter_catalog_school_type_idx ON public.school_filter_catalog USING btree (school_id, attr_type);


--
-- Name: school_financial_aid_settings_enabled_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_financial_aid_settings_enabled_idx ON public.school_financial_aid_settings USING btree (is_enabled) WHERE (is_enabled = true);


--
-- Name: school_menu_assets_school_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_menu_assets_school_idx ON public.school_menu_assets USING btree (school_id);


--
-- Name: school_menu_editors_school_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_menu_editors_school_idx ON public.school_menu_editors USING btree (school_id);


--
-- Name: school_products_by_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_products_by_active ON public.school_products USING btree (school_id, is_active);


--
-- Name: school_products_by_school; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX school_products_by_school ON public.school_products USING btree (school_id);


--
-- Name: school_staff_directory_school_email; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX school_staff_directory_school_email ON public.school_staff_directory USING btree (school_id, lower(email));


--
-- Name: school_staff_school_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX school_staff_school_email_idx ON public.school_staff USING btree (school_id, lower(email));


--
-- Name: staff_login_tokens_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_login_tokens_email_idx ON public.staff_login_tokens USING btree (lower(email), created_at);


--
-- Name: uidx_ghl_webhook_log_webhook_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uidx_ghl_webhook_log_webhook_id ON public.ghl_webhook_log USING btree (webhook_id) WHERE (webhook_id IS NOT NULL);


--
-- Name: uniq_fa_applications_household; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uniq_fa_applications_household ON public.fa_applications USING btree (school_id, family_id, academic_year);


--
-- Name: uniq_facts_balances; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uniq_facts_balances ON public.facts_balances USING btree (school_id, term, customer_name, facts_student_name);


--
-- Name: uq_votel_submissions_idem; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_votel_submissions_idem ON public.votel_submissions USING btree (parent_id, assignment_id, COALESCE(student_id, '00000000-0000-0000-0000-000000000000'::uuid), idempotency_key);


--
-- Name: uq_website_documents_slot; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_website_documents_slot ON public.website_documents USING btree (school_id, section, period_month, lower(label)) WHERE (period_month IS NOT NULL);


--
-- Name: attendance_events attendance_events_no_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER attendance_events_no_delete BEFORE DELETE ON public.attendance_events FOR EACH ROW EXECUTE FUNCTION public.attendance_events_block_modifications();


--
-- Name: attendance_events attendance_events_no_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER attendance_events_no_update BEFORE UPDATE ON public.attendance_events FOR EACH ROW EXECUTE FUNCTION public.attendance_events_block_modifications();


--
-- Name: attendance_events attendance_events_recompute_daily; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER attendance_events_recompute_daily AFTER INSERT OR UPDATE ON public.attendance_events FOR EACH ROW EXECUTE FUNCTION public.attendance_recompute_daily_row();


--
-- Name: discount_policies discount_policies_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER discount_policies_touch BEFORE UPDATE ON public.discount_policies FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: fa_application_students fa_app_students_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER fa_app_students_touch BEFORE UPDATE ON public.fa_application_students FOR EACH ROW EXECUTE FUNCTION public.fa_app_students_touch_updated_at();


--
-- Name: fa_applications fa_apps_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER fa_apps_touch BEFORE UPDATE ON public.fa_applications FOR EACH ROW EXECUTE FUNCTION public.fa_applications_touch_updated_at();


--
-- Name: family_tuition_enrollments ftenroll_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER ftenroll_touch BEFORE UPDATE ON public.family_tuition_enrollments FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: invoices invoices_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER invoices_touch BEFORE UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: payment_accounts payment_accounts_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER payment_accounts_touch BEFORE UPDATE ON public.payment_accounts FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: payment_methods payment_methods_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER payment_methods_touch BEFORE UPDATE ON public.payment_methods FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: payment_plans payment_plans_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER payment_plans_touch BEFORE UPDATE ON public.payment_plans FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: payments payments_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER payments_touch BEFORE UPDATE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: pickup_persons pickup_persons_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER pickup_persons_touch BEFORE UPDATE ON public.pickup_persons FOR EACH ROW EXECUTE FUNCTION public.pickup_persons_touch_updated_at();


--
-- Name: portal_form_definitions portal_form_defs_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER portal_form_defs_touch BEFORE UPDATE ON public.portal_form_definitions FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: portal_form_submissions portal_form_subs_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER portal_form_subs_touch BEFORE UPDATE ON public.portal_form_submissions FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: school_branding school_branding_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER school_branding_updated_at BEFORE UPDATE ON public.school_branding FOR EACH ROW EXECUTE FUNCTION public.school_branding_set_updated_at();


--
-- Name: school_field_schemas school_field_schemas_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER school_field_schemas_updated_at BEFORE UPDATE ON public.school_field_schemas FOR EACH ROW EXECUTE FUNCTION public.school_field_schemas_set_updated_at();


--
-- Name: school_payment_config school_payment_config_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER school_payment_config_touch BEFORE UPDATE ON public.school_payment_config FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: student_health_profiles student_health_profiles_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER student_health_profiles_touch BEFORE UPDATE ON public.student_health_profiles FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: enrollment_billing_shares trg_validate_enrollment_billing_shares; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER trg_validate_enrollment_billing_shares AFTER INSERT OR DELETE OR UPDATE ON public.enrollment_billing_shares DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.validate_enrollment_billing_shares();


--
-- Name: tuition_grids tuition_grids_touch; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tuition_grids_touch BEFORE UPDATE ON public.tuition_grids FOR EACH ROW EXECUTE FUNCTION public.portal_form_defs_touch_updated_at();


--
-- Name: attendance_events attendance_events_performed_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_performed_by_parent_id_fkey FOREIGN KEY (performed_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: attendance_events attendance_events_performed_by_pickup_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_performed_by_pickup_person_id_fkey FOREIGN KEY (performed_by_pickup_person_id) REFERENCES public.pickup_persons(id);


--
-- Name: attendance_events attendance_events_picked_up_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_picked_up_by_parent_id_fkey FOREIGN KEY (picked_up_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: attendance_events attendance_events_picked_up_by_pickup_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_picked_up_by_pickup_person_id_fkey FOREIGN KEY (picked_up_by_pickup_person_id) REFERENCES public.pickup_persons(id) ON DELETE SET NULL;


--
-- Name: attendance_events attendance_events_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: attendance_events attendance_events_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_events
    ADD CONSTRAINT attendance_events_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE RESTRICT;


--
-- Name: attendance_signatures attendance_signatures_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.attendance_signatures
    ADD CONSTRAINT attendance_signatures_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: classrooms classrooms_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.classrooms
    ADD CONSTRAINT classrooms_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: credit_applications credit_applications_credit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_applications
    ADD CONSTRAINT credit_applications_credit_id_fkey FOREIGN KEY (credit_id) REFERENCES public.family_credits(id) ON DELETE CASCADE;


--
-- Name: credit_applications credit_applications_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credit_applications
    ADD CONSTRAINT credit_applications_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;


--
-- Name: csv_migrations csv_migrations_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.csv_migrations
    ADD CONSTRAINT csv_migrations_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: daily_attendance daily_attendance_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.daily_attendance
    ADD CONSTRAINT daily_attendance_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: daily_attendance daily_attendance_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.daily_attendance
    ADD CONSTRAINT daily_attendance_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: discount_applications discount_applications_discount_policy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_discount_policy_id_fkey FOREIGN KEY (discount_policy_id) REFERENCES public.discount_policies(id) ON DELETE RESTRICT;


--
-- Name: discount_applications discount_applications_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: discount_applications discount_applications_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;


--
-- Name: discount_applications discount_applications_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_applications
    ADD CONSTRAINT discount_applications_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: discount_policies discount_policies_fa_application_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_policies
    ADD CONSTRAINT discount_policies_fa_application_id_fkey FOREIGN KEY (fa_application_id) REFERENCES public.fa_applications(id) ON DELETE CASCADE;


--
-- Name: discount_policies discount_policies_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.discount_policies
    ADD CONSTRAINT discount_policies_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: donor_tags donor_tags_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.donor_tags
    ADD CONSTRAINT donor_tags_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: dp_donors dp_donors_matched_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_donors
    ADD CONSTRAINT dp_donors_matched_family_id_fkey FOREIGN KEY (matched_family_id) REFERENCES public.families(id) ON DELETE SET NULL;


--
-- Name: dp_donors dp_donors_matched_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_donors
    ADD CONSTRAINT dp_donors_matched_parent_id_fkey FOREIGN KEY (matched_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: dp_donors dp_donors_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_donors
    ADD CONSTRAINT dp_donors_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: dp_gifts dp_gifts_donor_uuid_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_gifts
    ADD CONSTRAINT dp_gifts_donor_uuid_fkey FOREIGN KEY (donor_uuid) REFERENCES public.dp_donors(id) ON DELETE SET NULL;


--
-- Name: dp_gifts dp_gifts_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dp_gifts
    ADD CONSTRAINT dp_gifts_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: enrollment_billing_shares enrollment_billing_shares_enrollment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_billing_shares
    ADD CONSTRAINT enrollment_billing_shares_enrollment_id_fkey FOREIGN KEY (enrollment_id) REFERENCES public.family_tuition_enrollments(id) ON DELETE CASCADE;


--
-- Name: enrollment_billing_shares enrollment_billing_shares_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_billing_shares
    ADD CONSTRAINT enrollment_billing_shares_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE RESTRICT;


--
-- Name: enrollment_billing_shares enrollment_billing_shares_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_billing_shares
    ADD CONSTRAINT enrollment_billing_shares_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: enrollment_invites enrollment_invites_consumed_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_consumed_submission_id_fkey FOREIGN KEY (consumed_submission_id) REFERENCES public.portal_form_submissions(id) ON DELETE SET NULL;


--
-- Name: enrollment_invites enrollment_invites_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: enrollment_invites enrollment_invites_form_definition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_form_definition_id_fkey FOREIGN KEY (form_definition_id) REFERENCES public.portal_form_definitions(id) ON DELETE CASCADE;


--
-- Name: enrollment_invites enrollment_invites_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: enrollment_invites enrollment_invites_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_invites
    ADD CONSTRAINT enrollment_invites_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: enrollment_status_ledger enrollment_status_ledger_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollment_status_ledger
    ADD CONSTRAINT enrollment_status_ledger_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: enrollments enrollments_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollments
    ADD CONSTRAINT enrollments_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: enrollments enrollments_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.enrollments
    ADD CONSTRAINT enrollments_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: fa_application_files fa_application_files_application_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_files
    ADD CONSTRAINT fa_application_files_application_id_fkey FOREIGN KEY (application_id) REFERENCES public.fa_applications(id) ON DELETE CASCADE;


--
-- Name: fa_application_files fa_application_files_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_files
    ADD CONSTRAINT fa_application_files_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: fa_application_files fa_application_files_uploaded_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_files
    ADD CONSTRAINT fa_application_files_uploaded_by_parent_id_fkey FOREIGN KEY (uploaded_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: fa_application_students fa_application_students_application_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_students
    ADD CONSTRAINT fa_application_students_application_id_fkey FOREIGN KEY (application_id) REFERENCES public.fa_applications(id) ON DELETE CASCADE;


--
-- Name: fa_application_students fa_application_students_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_application_students
    ADD CONSTRAINT fa_application_students_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: fa_applications fa_applications_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_applications
    ADD CONSTRAINT fa_applications_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: fa_applications fa_applications_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_applications
    ADD CONSTRAINT fa_applications_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: fa_applications fa_applications_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fa_applications
    ADD CONSTRAINT fa_applications_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: facts_account_ledger facts_account_ledger_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_account_ledger
    ADD CONSTRAINT facts_account_ledger_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: facts_account_ledger facts_account_ledger_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_account_ledger
    ADD CONSTRAINT facts_account_ledger_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: facts_balances facts_balances_matched_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_balances
    ADD CONSTRAINT facts_balances_matched_customer_id_fkey FOREIGN KEY (matched_customer_id) REFERENCES public.facts_customers(id) ON DELETE SET NULL;


--
-- Name: facts_balances facts_balances_matched_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_balances
    ADD CONSTRAINT facts_balances_matched_family_id_fkey FOREIGN KEY (matched_family_id) REFERENCES public.families(id) ON DELETE SET NULL;


--
-- Name: facts_balances facts_balances_matched_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_balances
    ADD CONSTRAINT facts_balances_matched_student_id_fkey FOREIGN KEY (matched_student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: facts_balances facts_balances_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_balances
    ADD CONSTRAINT facts_balances_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: facts_customers facts_customers_matched_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_customers
    ADD CONSTRAINT facts_customers_matched_family_id_fkey FOREIGN KEY (matched_family_id) REFERENCES public.families(id) ON DELETE SET NULL;


--
-- Name: facts_customers facts_customers_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_customers
    ADD CONSTRAINT facts_customers_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: facts_students facts_students_matched_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_students
    ADD CONSTRAINT facts_students_matched_student_id_fkey FOREIGN KEY (matched_student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: facts_students facts_students_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_students
    ADD CONSTRAINT facts_students_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: facts_transactions facts_transactions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_transactions
    ADD CONSTRAINT facts_transactions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: facts_transactions facts_transactions_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.facts_transactions
    ADD CONSTRAINT facts_transactions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: families families_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.families
    ADD CONSTRAINT families_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: family_credits family_credits_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_credits
    ADD CONSTRAINT family_credits_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: family_credits family_credits_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_credits
    ADD CONSTRAINT family_credits_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: family_credits family_credits_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_credits
    ADD CONSTRAINT family_credits_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: family_tuition_enrollments family_tuition_enrollments_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: family_tuition_enrollments family_tuition_enrollments_payment_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_payment_plan_id_fkey FOREIGN KEY (payment_plan_id) REFERENCES public.payment_plans(id) ON DELETE RESTRICT;


--
-- Name: family_tuition_enrollments family_tuition_enrollments_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: family_tuition_enrollments family_tuition_enrollments_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: family_tuition_enrollments family_tuition_enrollments_tuition_grid_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.family_tuition_enrollments
    ADD CONSTRAINT family_tuition_enrollments_tuition_grid_id_fkey FOREIGN KEY (tuition_grid_id) REFERENCES public.tuition_grids(id) ON DELETE RESTRICT;


--
-- Name: form_reminder_log form_reminder_log_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.form_reminder_log
    ADD CONSTRAINT form_reminder_log_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_contact_field_values ghl_contact_field_values_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contact_field_values
    ADD CONSTRAINT ghl_contact_field_values_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_contact_tags ghl_contact_tags_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contact_tags
    ADD CONSTRAINT ghl_contact_tags_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_contacts ghl_contacts_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_contacts
    ADD CONSTRAINT ghl_contacts_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_opportunities ghl_opportunities_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_opportunities
    ADD CONSTRAINT ghl_opportunities_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_opportunity_stage_changes ghl_opportunity_stage_changes_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_opportunity_stage_changes
    ADD CONSTRAINT ghl_opportunity_stage_changes_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_tag_changes ghl_tag_changes_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_tag_changes
    ADD CONSTRAINT ghl_tag_changes_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: ghl_webhook_log ghl_webhook_log_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ghl_webhook_log
    ADD CONSTRAINT ghl_webhook_log_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: invoice_line_items invoice_line_items_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;


--
-- Name: invoice_line_items invoice_line_items_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_line_items
    ADD CONSTRAINT invoice_line_items_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: invoices invoices_autopay_payment_method_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_autopay_payment_method_id_fkey FOREIGN KEY (autopay_payment_method_id) REFERENCES public.payment_methods(id) ON DELETE SET NULL;


--
-- Name: invoices invoices_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: invoices invoices_responsible_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_responsible_parent_id_fkey FOREIGN KEY (responsible_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: invoices invoices_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: invoices invoices_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: onboarding_documents onboarding_documents_onboarding_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_documents
    ADD CONSTRAINT onboarding_documents_onboarding_id_fkey FOREIGN KEY (onboarding_id) REFERENCES public.school_onboarding(id) ON DELETE CASCADE;


--
-- Name: onboarding_task_state onboarding_task_state_onboarding_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_task_state
    ADD CONSTRAINT onboarding_task_state_onboarding_id_fkey FOREIGN KEY (onboarding_id) REFERENCES public.school_onboarding(id) ON DELETE CASCADE;


--
-- Name: parent_magic_link_tokens parent_magic_link_tokens_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_magic_link_tokens
    ADD CONSTRAINT parent_magic_link_tokens_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE CASCADE;


--
-- Name: parent_magic_link_tokens parent_magic_link_tokens_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_magic_link_tokens
    ADD CONSTRAINT parent_magic_link_tokens_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: parent_password_reset_tokens parent_password_reset_tokens_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_password_reset_tokens
    ADD CONSTRAINT parent_password_reset_tokens_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE CASCADE;


--
-- Name: parent_password_reset_tokens parent_password_reset_tokens_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_password_reset_tokens
    ADD CONSTRAINT parent_password_reset_tokens_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: parent_portal_audit_log parent_portal_audit_log_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_portal_audit_log
    ADD CONSTRAINT parent_portal_audit_log_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE SET NULL;


--
-- Name: parent_portal_audit_log parent_portal_audit_log_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_portal_audit_log
    ADD CONSTRAINT parent_portal_audit_log_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: parent_portal_audit_log parent_portal_audit_log_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_portal_audit_log
    ADD CONSTRAINT parent_portal_audit_log_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE SET NULL;


--
-- Name: parent_sessions parent_sessions_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_sessions
    ADD CONSTRAINT parent_sessions_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE CASCADE;


--
-- Name: parent_sessions parent_sessions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_sessions
    ADD CONSTRAINT parent_sessions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: parent_student_assignments parent_student_assignments_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_student_assignments
    ADD CONSTRAINT parent_student_assignments_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) ON DELETE CASCADE;


--
-- Name: parent_student_assignments parent_student_assignments_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_student_assignments
    ADD CONSTRAINT parent_student_assignments_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: parent_student_assignments parent_student_assignments_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_student_assignments
    ADD CONSTRAINT parent_student_assignments_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: parent_uploads parent_uploads_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: parent_uploads parent_uploads_form_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_form_id_fkey FOREIGN KEY (form_id) REFERENCES public.school_forms(id) ON DELETE SET NULL;


--
-- Name: parent_uploads parent_uploads_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: parent_uploads parent_uploads_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: parent_uploads parent_uploads_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parent_uploads
    ADD CONSTRAINT parent_uploads_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: parents parents_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parents
    ADD CONSTRAINT parents_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: parents parents_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.parents
    ADD CONSTRAINT parents_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: payment_accounts payment_accounts_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_accounts
    ADD CONSTRAINT payment_accounts_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: payment_methods payment_methods_added_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_added_by_parent_id_fkey FOREIGN KEY (added_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: payment_methods payment_methods_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: payment_methods payment_methods_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_methods
    ADD CONSTRAINT payment_methods_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: payment_plans payment_plans_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_plans
    ADD CONSTRAINT payment_plans_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: payments payments_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: payments payments_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE SET NULL;


--
-- Name: payments payments_paid_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_paid_by_parent_id_fkey FOREIGN KEY (paid_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: payments payments_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: pickup_person_students pickup_person_students_pickup_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_person_students
    ADD CONSTRAINT pickup_person_students_pickup_person_id_fkey FOREIGN KEY (pickup_person_id) REFERENCES public.pickup_persons(id) ON DELETE CASCADE;


--
-- Name: pickup_person_students pickup_person_students_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_person_students
    ADD CONSTRAINT pickup_person_students_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: pickup_person_students pickup_person_students_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_person_students
    ADD CONSTRAINT pickup_person_students_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: pickup_persons pickup_persons_added_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_persons
    ADD CONSTRAINT pickup_persons_added_by_parent_id_fkey FOREIGN KEY (added_by_parent_id) REFERENCES public.parents(id) ON DELETE CASCADE;


--
-- Name: pickup_persons pickup_persons_family_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_persons
    ADD CONSTRAINT pickup_persons_family_fk FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: pickup_persons pickup_persons_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_persons
    ADD CONSTRAINT pickup_persons_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: pickup_pin_attempts pickup_pin_attempts_pickup_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_pin_attempts
    ADD CONSTRAINT pickup_pin_attempts_pickup_person_id_fkey FOREIGN KEY (pickup_person_id) REFERENCES public.pickup_persons(id) ON DELETE SET NULL;


--
-- Name: pickup_pin_attempts pickup_pin_attempts_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pickup_pin_attempts
    ADD CONSTRAINT pickup_pin_attempts_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_form_definitions portal_form_definitions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_definitions
    ADD CONSTRAINT portal_form_definitions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_form_pdf_templates portal_form_pdf_templates_form_definition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_pdf_templates
    ADD CONSTRAINT portal_form_pdf_templates_form_definition_id_fkey FOREIGN KEY (form_definition_id) REFERENCES public.portal_form_definitions(id) ON DELETE CASCADE;


--
-- Name: portal_form_pdf_templates portal_form_pdf_templates_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_pdf_templates
    ADD CONSTRAINT portal_form_pdf_templates_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_form_submission_files portal_form_submission_files_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submission_files
    ADD CONSTRAINT portal_form_submission_files_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_form_submission_files portal_form_submission_files_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submission_files
    ADD CONSTRAINT portal_form_submission_files_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES public.portal_form_submissions(id) ON DELETE CASCADE;


--
-- Name: portal_form_submission_files portal_form_submission_files_uploaded_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submission_files
    ADD CONSTRAINT portal_form_submission_files_uploaded_by_parent_id_fkey FOREIGN KEY (uploaded_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: portal_form_submissions portal_form_submissions_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: portal_form_submissions portal_form_submissions_form_definition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_form_definition_id_fkey FOREIGN KEY (form_definition_id) REFERENCES public.portal_form_definitions(id) ON DELETE CASCADE;


--
-- Name: portal_form_submissions portal_form_submissions_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE SET NULL;


--
-- Name: portal_form_submissions portal_form_submissions_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: portal_form_submissions portal_form_submissions_parent_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_parent_submission_id_fkey FOREIGN KEY (parent_submission_id) REFERENCES public.portal_form_submissions(id) ON DELETE SET NULL;


--
-- Name: portal_form_submissions portal_form_submissions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_form_submissions portal_form_submissions_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_form_submissions
    ADD CONSTRAINT portal_form_submissions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: portal_migration_flags portal_migration_flags_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: portal_migration_flags portal_migration_flags_form_definition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_form_definition_id_fkey FOREIGN KEY (form_definition_id) REFERENCES public.portal_form_definitions(id) ON DELETE CASCADE;


--
-- Name: portal_migration_flags portal_migration_flags_resolved_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_resolved_by_parent_id_fkey FOREIGN KEY (resolved_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: portal_migration_flags portal_migration_flags_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: portal_migration_flags portal_migration_flags_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_migration_flags
    ADD CONSTRAINT portal_migration_flags_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: portal_notification_recipients portal_notification_recipients_notification_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.portal_notification_recipients
    ADD CONSTRAINT portal_notification_recipients_notification_id_fkey FOREIGN KEY (notification_id) REFERENCES public.portal_notifications(id) ON DELETE CASCADE;


--
-- Name: product_purchases product_purchases_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_purchases
    ADD CONSTRAINT product_purchases_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE SET NULL;


--
-- Name: product_purchases product_purchases_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_purchases
    ADD CONSTRAINT product_purchases_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.school_products(id) ON DELETE RESTRICT;


--
-- Name: product_purchases product_purchases_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_purchases
    ADD CONSTRAINT product_purchases_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: product_purchases product_purchases_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_purchases
    ADD CONSTRAINT product_purchases_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE SET NULL;


--
-- Name: school_branding school_branding_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_branding
    ADD CONSTRAINT school_branding_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_dashboards school_dashboards_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_dashboards
    ADD CONSTRAINT school_dashboards_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_document_categories school_document_categories_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_document_categories
    ADD CONSTRAINT school_document_categories_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_documents school_documents_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_documents
    ADD CONSTRAINT school_documents_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_facts_import_mappings school_facts_import_mappings_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_facts_import_mappings
    ADD CONSTRAINT school_facts_import_mappings_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_facts_imports school_facts_imports_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_facts_imports
    ADD CONSTRAINT school_facts_imports_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_field_catalog school_field_catalog_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_field_catalog
    ADD CONSTRAINT school_field_catalog_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_field_schemas school_field_schemas_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_field_schemas
    ADD CONSTRAINT school_field_schemas_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_filter_catalog school_filter_catalog_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_filter_catalog
    ADD CONSTRAINT school_filter_catalog_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_financial_aid_settings school_financial_aid_settings_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_financial_aid_settings
    ADD CONSTRAINT school_financial_aid_settings_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_forms school_forms_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_forms
    ADD CONSTRAINT school_forms_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_menu_assets school_menu_assets_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_assets
    ADD CONSTRAINT school_menu_assets_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_menu_editors school_menu_editors_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_menu_editors
    ADD CONSTRAINT school_menu_editors_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_onboarding school_onboarding_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_onboarding
    ADD CONSTRAINT school_onboarding_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE SET NULL;


--
-- Name: school_payment_config school_payment_config_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_payment_config
    ADD CONSTRAINT school_payment_config_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_products school_products_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_products
    ADD CONSTRAINT school_products_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_shared_documents school_shared_documents_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_shared_documents
    ADD CONSTRAINT school_shared_documents_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_staff school_staff_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_staff
    ADD CONSTRAINT school_staff_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: school_tag_catalog school_tag_catalog_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.school_tag_catalog
    ADD CONSTRAINT school_tag_catalog_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: staff_login_tokens staff_login_tokens_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_login_tokens
    ADD CONSTRAINT staff_login_tokens_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: staff_login_tokens staff_login_tokens_staff_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_login_tokens
    ADD CONSTRAINT staff_login_tokens_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES public.school_staff(id) ON DELETE CASCADE;


--
-- Name: stripe_webhook_log stripe_webhook_log_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_webhook_log
    ADD CONSTRAINT stripe_webhook_log_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE SET NULL;


--
-- Name: student_documents student_documents_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_documents
    ADD CONSTRAINT student_documents_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_documents student_documents_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_documents
    ADD CONSTRAINT student_documents_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: student_health_profiles student_health_profiles_reviewed_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_health_profiles
    ADD CONSTRAINT student_health_profiles_reviewed_by_parent_id_fkey FOREIGN KEY (reviewed_by_parent_id) REFERENCES public.parents(id) ON DELETE SET NULL;


--
-- Name: student_health_profiles student_health_profiles_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_health_profiles
    ADD CONSTRAINT student_health_profiles_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_health_profiles student_health_profiles_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_health_profiles
    ADD CONSTRAINT student_health_profiles_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: student_immunization_doses student_immunization_doses_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_doses
    ADD CONSTRAINT student_immunization_doses_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_immunization_doses student_immunization_doses_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_doses
    ADD CONSTRAINT student_immunization_doses_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: student_immunization_profile student_immunization_profile_certificate_document_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_profile
    ADD CONSTRAINT student_immunization_profile_certificate_document_id_fkey FOREIGN KEY (certificate_document_id) REFERENCES public.student_documents(id) ON DELETE SET NULL;


--
-- Name: student_immunization_profile student_immunization_profile_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_profile
    ADD CONSTRAINT student_immunization_profile_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_immunization_profile student_immunization_profile_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_immunization_profile
    ADD CONSTRAINT student_immunization_profile_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: student_notes student_notes_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_notes
    ADD CONSTRAINT student_notes_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_pickup_restrictions student_pickup_restrictions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_pickup_restrictions
    ADD CONSTRAINT student_pickup_restrictions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_pickup_restrictions student_pickup_restrictions_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_pickup_restrictions
    ADD CONSTRAINT student_pickup_restrictions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: student_vaccine_flags student_vaccine_flags_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_vaccine_flags
    ADD CONSTRAINT student_vaccine_flags_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: student_vaccine_flags student_vaccine_flags_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.student_vaccine_flags
    ADD CONSTRAINT student_vaccine_flags_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) ON DELETE CASCADE;


--
-- Name: students students_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.students
    ADD CONSTRAINT students_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) ON DELETE CASCADE;


--
-- Name: sync_attention sync_attention_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_attention
    ADD CONSTRAINT sync_attention_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: sync_health sync_health_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sync_health
    ADD CONSTRAINT sync_health_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: tuition_grids tuition_grids_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tuition_grids
    ADD CONSTRAINT tuition_grids_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_form_assignments votel_form_assignments_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_assignments
    ADD CONSTRAINT votel_form_assignments_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_form_assignments votel_form_assignments_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_assignments
    ADD CONSTRAINT votel_form_assignments_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_form_assignments votel_form_assignments_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_assignments
    ADD CONSTRAINT votel_form_assignments_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_form_imports votel_form_imports_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_form_imports
    ADD CONSTRAINT votel_form_imports_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_forms votel_forms_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_forms
    ADD CONSTRAINT votel_forms_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_parent_contacts votel_parent_contacts_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_parent_contacts
    ADD CONSTRAINT votel_parent_contacts_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_school_accounts votel_school_accounts_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_school_accounts
    ADD CONSTRAINT votel_school_accounts_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_student_slots votel_student_slots_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_student_slots
    ADD CONSTRAINT votel_student_slots_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_submission_files votel_submission_files_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submission_files
    ADD CONSTRAINT votel_submission_files_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_submission_files votel_submission_files_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submission_files
    ADD CONSTRAINT votel_submission_files_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES public.votel_submissions(id) ON DELETE CASCADE;


--
-- Name: votel_submission_files votel_submission_files_uploaded_by_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submission_files
    ADD CONSTRAINT votel_submission_files_uploaded_by_parent_id_fkey FOREIGN KEY (uploaded_by_parent_id) REFERENCES public.parents(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_submissions votel_submissions_assignment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_assignment_id_fkey FOREIGN KEY (assignment_id) REFERENCES public.votel_form_assignments(id);


--
-- Name: votel_submissions votel_submissions_family_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_family_id_fkey FOREIGN KEY (family_id) REFERENCES public.families(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_submissions votel_submissions_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parents(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: votel_submissions votel_submissions_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: votel_submissions votel_submissions_student_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.votel_submissions
    ADD CONSTRAINT votel_submissions_student_id_fkey FOREIGN KEY (student_id) REFERENCES public.students(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: website_documents website_documents_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_documents
    ADD CONSTRAINT website_documents_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: website_enquiries website_enquiries_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_enquiries
    ADD CONSTRAINT website_enquiries_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: website_gallery_albums website_gallery_albums_cover_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_albums
    ADD CONSTRAINT website_gallery_albums_cover_fk FOREIGN KEY (cover_photo_id) REFERENCES public.website_gallery_photos(id) ON DELETE SET NULL;


--
-- Name: website_gallery_albums website_gallery_albums_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_albums
    ADD CONSTRAINT website_gallery_albums_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: website_gallery_photos website_gallery_photos_album_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_photos
    ADD CONSTRAINT website_gallery_photos_album_id_fkey FOREIGN KEY (album_id) REFERENCES public.website_gallery_albums(id) ON DELETE CASCADE;


--
-- Name: website_gallery_photos website_gallery_photos_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_gallery_photos
    ADD CONSTRAINT website_gallery_photos_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- Name: widget_fetch_log widget_fetch_log_school_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.widget_fetch_log
    ADD CONSTRAINT widget_fetch_log_school_id_fkey FOREIGN KEY (school_id) REFERENCES public.schools(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


