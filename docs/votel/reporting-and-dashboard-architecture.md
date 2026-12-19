# Reporting and School Operations Hub — architecture direction

Status: documentation only. Findings are as reported by the team's investigation in Growth Suite Sandbox (synthetic data); this repo has not independently verified them. No code, widget removal, configuration change or deployment accompanies this note.

## 1. Reported native capabilities
Multiple custom dashboards and templates; KPI widgets; bar, line, pie, donut, funnel, table and other charts; custom-object reporting via the `custom_objects` data source; object-type-specific widgets; pipeline-stage aggregation; custom-field filtering and grouping; native Object Record UUID filtering; date-range controls; calculated metric cards; embedded external pages; native payment and transaction reporting. Aggregation queries ran successfully on synthetic Student, Application and Enrollment records.

## 2. Reported limitations
No cross-object joins within a widget; no verified chart-to-record drill-down; no verified dashboard-wide academic-year dropdown; no verified role-based dashboard access control; limited numeric/categorical analytics slots per object type; snapshot portability of dashboard object-type references unverified.

## 3. Unverified interfaces
Documented endpoint: `POST /api/dashboards/:dashboard_id/data`. In-app tools reportedly include `query_analytics`, `get_analytics_context`, `create_dashboard`, `update_dashboard`, `get_dashboard`, `get_dashboard_builder_context`. External availability and behaviour are unverified. We do not assume a native custom-object REST API exists. Nothing here is a dependency until proven through the read-only MCP PoC (still blocked on credentials).

## 4. Direction
- **Native dashboards** for standard admissions, enrollment, marketing and executive reporting — we do not rebuild general-purpose reporting.
- **Existing School Dashboard** evolves into a *School Operations Hub*: unified student profiles, cross-object relationships, family management, guardian authorization, enrollment-packet administration, requirement-level tracking, advanced analytics, financial aid, tuition/billing, role-specific operations, and drill-down to individual students.
- **Not now:** no removal or replacement of existing widgets. A feature-by-feature comparison of the current dashboard against native capability comes later; until then both coexist.

## 5. Reporting rules (binding on any future implementation)
1. **Academic-year-specific enrollment counts** — every enrollment metric is keyed by (school, academic year); a count with no year is invalid.
2. **Historical fidelity** — enrollment records preserve the grade and program *as of that year*; reports never re-derive history from the student's current grade.
3. **Admissions conversion** uses consistent cohorts (e.g. applications created in a window) followed through historical stage progression/events. Dividing current pipeline-stage counts is not a conversion rate and must not be presented as one.
4. **Protected data** — financial and medical information is excluded from general dashboards and exports and gated by explicit permissions (`view_financial`, `view_medical`); native dashboards must not be given such fields unless native role-based access is verified.
5. **Relationships** come from native Object Record references (see `native-sync-design.md`), never from shared parent contacts.
6. **No assumption that analytics slot mappings match across schools**; slot→meaning is per-school configuration validated at setup (like `NativeSchemaMap`), not hardcoded.
7. **No core reporting dependency on native workflow execution** (currently unreliable).
8. **Drill-down** in native dashboards is unverified; where record-level drill-down is required it is served by the Operations Hub, which enforces guardian/staff authorization itself.

## 6. Open questions for Votel / follow-up verification
External access to `query_analytics` and the dashboard data endpoint and their permission model; analytics slot limits and how they map per object; role-based dashboard visibility; embed behaviour/auth for embedded external pages; snapshot portability; whether historical stage-transition data is queryable for cohort conversion; payment/transaction report scope and PII.

## 7. Related
`native-sync-design.md`, `forms-and-requirements-architecture.md`, `M1-school-data-port-guardian-access-events.md`.
