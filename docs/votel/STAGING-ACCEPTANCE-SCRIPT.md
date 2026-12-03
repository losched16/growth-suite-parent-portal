# Manual acceptance script (staging; ~25 min). Synthetic school only.
Screenshots of the same flow (local, mock Votel): `screenshots/staging/01–14*.png`.

1. **Staff login** — dashboard `/staff`, enter staff email, copy link from server log, open. ✔ lands on school dashboard. Re-open link → rejected (single use). Cross-school email → rejected.
2. **Create form natively in Votel** (Votel UI, sandbox account), publish.
3. **Dashboard → Parent Portal Forms → Refresh**: form listed; compatibility shows ✔/✖ with plain-language reasons (e.g. payment, signature, file upload not supported).
4. **Review → Approve import** of a compatible form; confirm mapped contact fields and writable approvals.
5. **Assign** per family and per student; set Required, deadline, academic year; publish.
6. **Parent login** (staging parent) → Forms list shows Required/Overdue badges.
7. **Open form**: fields prefilled from Votel (read-only); identity fields locked.
8. **Submit** with writes OFF → status *pending* with explanation. ✔ nothing in Votel changed.
9. (Only after owner enables sandbox writes) submit again → *synced*; contact field verified by read-back.
10. **Conflict**: edit the same field in Votel before sync → *conflict*; dashboard "Keep Votel value" / "Apply parent answer" works.
11. **Failure**: use a non-enabled field type → *failed_permanent* with `field_validation` explanation in dashboard.
12. **History** and **Documents** pages load; signed docs list.
13. **Dashboard completion** table shows completion + sync status per family.
14. Legacy pages (family hub, onboarding, payments screens) still render with flags on.
