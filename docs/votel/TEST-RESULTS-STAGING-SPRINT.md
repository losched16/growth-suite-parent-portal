# Security + regression results (labels: REAL-DB / MOCK / E2E-LOCAL(mock Votel, real Next apps + real Postgres) / LIVE)
| Suite | Result | Evidence type |
|---|---|---|
| Portal unit (`npm run test:votel`) | 85/85 | MOCK |
| Portal DB (`npm run -s test:votel:db`) | 36/36 incl. conflict, clear, votel_002 matrix, both migrations | REAL-DB |
| Dashboards unit | pass (admin.test.ts 8/8) | MOCK |
| Dashboards DB | 19/19 | REAL-DB |
| `tsc --noEmit` both repos | clean | — |
| e2e happy path | 27/27 | E2E-LOCAL |
| e2e failures | 18/18 | E2E-LOCAL |
| Regression flags on vs off | 8/8; 18 portal + 22 dashboard legacy pages identical | E2E-LOCAL |
| Textarea write to real Votel | verified earlier (update + read-back + restore) | LIVE |
| Other field types, clearing, multiselect | not verified | PROPOSED (LIVE-FIELD-TEST-PLAN-PROPOSED.md) |
| Pooler | probe passes on direct PG; pooler run not done | REAL-DB / NOT RUN |

Security checks covered: browser cannot name contact/field/account (tampered keys rejected); locked/identity fields refused; cross-family/cross-school/cross-student denied; stale-value conflict; no credentials in logs; staging guard refuses prod-like config (unit); staff login single-use, cross-school and anonymous redirected; no auth bypass added.
