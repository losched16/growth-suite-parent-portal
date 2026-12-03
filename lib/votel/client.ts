// Votel server-side API client.
//
// SERVER ONLY. The API key is read from VOTEL_API_KEY by the caller and held
// in a closure; it is sent solely in the X-API-Key header and is never placed
// in an error message, a log line, a URL, or a thrown object.
//
// Safety properties (all covered by tests):
//  - Reads retry with exponential backoff on 429 / 5xx / network errors,
//    honouring Retry-After.
//  - Writes NEVER retry inside the client. A write whose outcome is ambiguous
//    (timeout, 5xx) must be settled by the reconciler (read-after-write),
//    otherwise a retry could double-apply.
//  - Writes are refused unless writesEnabled === true AND the contact id is in
//    writeAllowlist (when one is supplied). Production default: disabled.
//  - Error messages contain method + path + status only — never response bodies
//    (which can carry contact PII).
//
// VERIFIED (2026-12-03, sandbox): the write request shape (see buildLeadWrite) is {updates:{<field_key>:value}} per Votel's
// published LeadViewUpdateRequest schema, confirmed by a live update + independent readback + restore on a fictional contact.

import type { VotelForm, VotelLead } from './types.ts';
import { parseLeadView, validatePatch, writePolicyFromEnv, type FieldSpecs, type WritePolicy } from './contact-fields.ts';

export class VotelApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly retryable: boolean;
  constructor(method: string, path: string, status: number, note?: string) {
    // Path may contain a contact UUID (not PII on its own). No body, no headers.
    super(`Votel ${method} ${path} -> ${status}${note ? ` (${note})` : ''}`);
    this.name = 'VotelApiError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.retryable = status === 0 || status === 429 || status >= 500;
  }
}

export class VotelWriteBlockedError extends Error {
  constructor(reason: string) {
    super(`Votel write blocked: ${reason}`);
    this.name = 'VotelWriteBlockedError';
  }
}

export interface VotelClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxReadRetries?: number;
  timeoutMs?: number;
  /** Master switch. Default false: the client cannot write. */
  writesEnabled?: boolean;
  /** When set, writes are limited to these contact ids (used for the sandbox live test). */
  writeAllowlist?: ReadonlySet<string>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertUuid(v: string, what: string): void {
  if (!UUID_RE.test(v)) throw new Error(`${what} is not a UUID`);
}

export interface LeadWriteRequest { method: 'PATCH'; path: string; body: unknown }

/**
 * Request shape for PATCH /api/leads/{lead_id}/view.
 * Source: Votel's published OpenAPI schema for this operation (docs.votel.ai, "Update Lead View"):
 *   body = LeadViewUpdateRequest { updates: object }   (updates REQUIRED; additionalProperties allowed)
 *   keys of `updates` are field keys as listed in GET /leads/{id}/view -> field_specs (flat, e.g. "custom_student_1_allergies").
 * Confirmed by a live 422 on the previous wrong body: {"detail":[{"type":"missing","loc":["body","updates"],"msg":"Field required"}]}.
 * Regression: sending {custom_fields:{...}} is rejected by Votel with exactly that 422 (see lib/votel/__tests__/client.test.ts).
 */
export function buildLeadWrite(contactId: string, fields: Record<string, string>): LeadWriteRequest {
  assertUuid(contactId, 'contactId');
  return { method: 'PATCH', path: `/leads/${contactId}/view`, body: { updates: fields } };
}

export class VotelClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxReadRetries: number;
  private readonly timeoutMs: number;
  private readonly writesEnabled: boolean;
  private readonly writeAllowlist?: ReadonlySet<string>;

  constructor(opts: VotelClientOptions) {
    if (!opts.apiKey) throw new Error('VotelClient: apiKey is required');
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? 'https://app.votel.ai/api').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxReadRetries = opts.maxReadRetries ?? 3;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.writesEnabled = opts.writesEnabled === true;
    this.writeAllowlist = opts.writeAllowlist;
  }

  /** Never reveal the key, even via JSON.stringify / console.log of the client. */
  toJSON(): Record<string, unknown> { return { baseUrl: this.baseUrl, writesEnabled: this.writesEnabled }; }

  private async raw(method: string, path: string, body?: unknown): Promise<Response> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: {
          Accept: 'application/json',
          'X-API-Key': this.apiKey,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch {
      throw new VotelApiError(method, path, 0, 'network error or timeout');
    } finally {
      clearTimeout(t);
    }
  }

  private async getJson<T>(path: string): Promise<T> {
    let attempt = 0;
    for (;;) {
      let res: Response | null = null;
      let err: VotelApiError | null = null;
      try { res = await this.raw('GET', path); } catch (e) { err = e as VotelApiError; }
      if (res && res.ok) return (await res.json()) as T;
      const status = res ? res.status : 0;
      const e = err ?? new VotelApiError('GET', path, status);
      if (!e.retryable || attempt >= this.maxReadRetries) throw e;
      const ra = res ? Number(res.headers.get('retry-after')) : NaN;
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : Math.min(250 * 2 ** attempt, 8_000);
      attempt++;
      await this.sleep(wait);
    }
  }

  async getLead(contactId: string): Promise<VotelLead> {
    assertUuid(contactId, 'contactId');
    return this.getJson<VotelLead>(`/leads/${contactId}`);
  }

  /** GET /leads/{id}/view: live custom field values AND Votel's own field_specs (type/options/readonly). Read-only. */
  async getLeadView(contactId: string): Promise<{ customFields: Record<string, string | null>; specs: FieldSpecs; updatedAt: string | null }> {
    assertUuid(contactId, 'contactId');
    return parseLeadView(await this.getJson<unknown>(`/leads/${contactId}/view`));
  }

  async getForm(formId: string): Promise<VotelForm> {
    assertUuid(formId, 'formId');
    return this.getJson<VotelForm>(`/forms/${formId}`);
  }

  /** The API has no lightweight list: this returns every form WITH full nodes (no contact data). */
  listForms(): Promise<VotelForm[]> {
    return this.getJson<VotelForm[]>('/forms?limit=100');
  }

  /**
   * Single, non-retried write attempt. Resolves to the HTTP status; throws
   * VotelWriteBlockedError when disabled / not allowlisted, VotelApiError on
   * any non-2xx. A thrown VotelApiError with status 0 or >=500 means the
   * outcome is AMBIGUOUS — callers must settle it by reading the contact.
   */
  async writeLeadCustomFields(contactId: string, customFields: Record<string, string>, validate?: { specs: FieldSpecs; policy?: WritePolicy }): Promise<number> {
    if (!this.writesEnabled) throw new VotelWriteBlockedError('writes are disabled');
    if (this.writeAllowlist && !this.writeAllowlist.has(contactId)) throw new VotelWriteBlockedError('contact not on the write allowlist');
    if (Object.keys(customFields).length === 0) throw new VotelWriteBlockedError('empty patch');
    // Wire-boundary allowlist (defence in depth; the domain layer has already checked authorization):
    //  - every key must be a custom_* key (standard/identity fields are never sent from the portal)
    //  - every value must be a string
    //  - when Votel's field_specs are supplied, key must exist, be non-readonly, of an enabled type, and the value must validate for that type.
    for (const [k, v] of Object.entries(customFields)) {
      if (!/^custom_[a-z0-9_]+$/.test(k)) throw new VotelWriteBlockedError(`field "${k.slice(0, 40)}" is not an allowed custom_* key`);
      if (typeof v !== 'string') throw new VotelWriteBlockedError('field values must be strings');
    }
    if (validate) {
      const errs = validatePatch(validate.specs, customFields, validate.policy ?? writePolicyFromEnv());
      const bad = Object.entries(errs);
      if (bad.length) throw new VotelWriteBlockedError(`field validation: ${bad.map(([k, c]) => `${k.slice(0, 40)}=${c}`).join(', ')}`);
    }
    const req = buildLeadWrite(contactId, customFields);
    const res = await this.raw(req.method, req.path, req.body);
    if (!res.ok) throw new VotelApiError(req.method, req.path, res.status);
    // Observed live 2026-12-03: 200 {success:boolean, updated_fields:string[], validation_errors:[]}.
    // A 200 with success:false or any validation error is a REJECTION (not retryable). Read-after-write still decides "synced".
    let body = null as { success?: unknown; validation_errors?: unknown } | null;
    try { body = (await res.json()) as { success?: unknown; validation_errors?: unknown }; } catch { /* non-JSON 200: leave to read-after-write */ }
    if (body && (body.success === false || (Array.isArray(body.validation_errors) && body.validation_errors.length > 0))) {
      throw new VotelApiError(req.method, req.path, 422, 'rejected by field validation');
    }
    return res.status;
  }
}
