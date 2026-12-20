// Transport-neutral contract for reading native Growth Suite custom objects.
// Everything above this boundary (validation, NativeSchoolDataSource, SchoolDataPort adapters) sees ONLY these types,
// so the transport can be swapped: structured MCP, a supported REST API, or (sandbox experiments only) the
// formatted-text MCP parser. Nothing here is a general MCP execution interface.

export type TransportKind = 'structured-mcp' | 'rest' | 'formatted-text-mcp';

/** 'summary' = a subset of fields (list output); 'detail' = every NON-EMPTY field (get output). Empty and absent are indistinguishable. */
export interface RawNativeRecord {
  objectKey: string;
  id: string;                       // native Object Record UUID, lower-cased
  name: string;
  pipeline: string | null;
  stage: string | null;
  fields: Record<string, string>;   // field key -> raw string value
  contactIds: string[];             // contact UUIDs only (names are never retained)
  completeness: 'summary' | 'detail';
}
export interface RawPage { records: RawNativeRecord[]; nextCursor: string | null; reportedTotal: number | null }
export interface ListQuery { objectKey: string; filters?: Array<{ field: string; equals: string }>; limit?: number; cursor?: string | null }

export interface NativeRecordTransport {
  readonly kind: TransportKind;
  /** false for anything not explicitly approved for production; sandbox-only transports must say so. */
  readonly productionApproved: boolean;
  list(q: ListQuery): Promise<RawPage>;
  /** By native UUID only; names are never used to fetch (a name two records share is ambiguous). */
  get(objectKey: string, id: string): Promise<RawNativeRecord>;
}

/** Per-object configuration (per school; sandbox values are never defaults). */
export interface ObjectConfig {
  objectKey: string;        // logical key used by callers ('student' | 'application' | 'enrollment')
  argName: string;          // value sent as the tool's `object` argument (type slug or plural name)
  pluralLabel: string;      // header label in list responses
  singularLabel: string;    // header label in detail responses
  fieldKeys: string[];      // expected custom field keys IN SCHEMA ORDER; anything else is rejected
}

export type ParseErrorCode =
  | 'unexpected_format' | 'control_chars' | 'too_large' | 'wrong_object_type' | 'count_mismatch' | 'bad_cursor'
  | 'bad_line' | 'ambiguous_delimiter' | 'duplicate_field' | 'unexpected_field' | 'field_order' | 'bad_uuid'
  | 'multiline_value_unsupported' | 'id_mismatch' | 'remote_error' | 'structured_content_unsupported'
  | 'sandbox_only' | 'blocked_tool' | 'bad_request';
export class NativeParseError extends Error {
  readonly code: ParseErrorCode;
  constructor(code: ParseErrorCode, detail = '') { super(`native-mcp:${code}${detail ? `:${detail.slice(0, 160)}` : ''}`); this.name = 'NativeParseError'; this.code = code; }
}
