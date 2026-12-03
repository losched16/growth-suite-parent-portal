// Live prefill from the authorized Votel contact(s).
//
// Standard fields come from the parent's OWN contact; custom_* fields from the
// FAMILY contact. Fields outside the request's student scope are omitted (not
// blanked), so a restricted parent never receives a sibling's data even in the
// rendered HTML. Output is shaped for the existing renderer's `contactFields`
// prop (contact field key -> string).

import { classifyContactField } from './form-adapter.ts';
import { fieldInScope, type AuthorizedContext } from './authz.ts';
import type { VotelLead } from './types.ts';

export interface LeadReader { getLead(contactId: string): Promise<VotelLead> }

export async function loadVotelPrefill(
  ctx: Pick<AuthorizedContext, 'mappings' | 'allowedSlots' | 'ownContactId' | 'familyContactId'>,
  reader: LeadReader,
): Promise<Record<string, string>> {
  const fields = Object.values(ctx.mappings);
  if (fields.length === 0) return {};
  const needsOwn = fields.some((f) => classifyContactField(f).kind === 'standard');
  const needsFamily = fields.some((f) => classifyContactField(f).kind !== 'standard');
  const own = needsOwn ? await reader.getLead(ctx.ownContactId) : null;
  const family = needsFamily
    ? (ctx.familyContactId === ctx.ownContactId && own ? own : await reader.getLead(ctx.familyContactId))
    : null;

  const out: Record<string, string> = {};
  for (const f of fields) {
    if (!fieldInScope(ctx, f)) continue;
    const c = classifyContactField(f);
    let v: string | null | undefined;
    if (c.kind === 'standard') v = (own as unknown as Record<string, string | null> | null)?.[c.field];
    else v = family?.custom_fields?.[f];
    if (typeof v === 'string' && v.trim() !== '') out[f] = v.trim();
  }
  return out;
}
