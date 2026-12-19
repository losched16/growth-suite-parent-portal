// Adapter selection. Today only the legacy adapter exists, so every school resolves to it: wiring this in changes no
// behaviour. Later adapters (read-model, object-api) are chosen per school here, behind a flag — never in pages.
import { pgLegacyPort } from './pg-legacy.ts';
import type { SchoolDataPort } from './port.ts';

export type { SchoolDataPort, StudentRecord, EnrollmentRecord, PortContext } from './port.ts';
export { SchoolDataError } from './port.ts';

export function schoolDataFor(_schoolId: string): SchoolDataPort {
  void _schoolId;
  return pgLegacyPort;
}
