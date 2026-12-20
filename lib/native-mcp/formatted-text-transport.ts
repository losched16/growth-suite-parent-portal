// EXPERIMENTAL, SANDBOX ONLY transport over the formatted-text MCP responses. productionApproved is permanently false.
// Not a general MCP interface: the injected caller can only ever be invoked with two read tool names, and this class
// refuses to construct unless explicitly told it is talking to the sandbox and the process is not production.
import { NativeParseError, type ListQuery, type NativeRecordTransport, type ObjectConfig, type RawNativeRecord, type RawPage } from './types.ts';
import { parseDetailText, parseListText, UUID_RE } from './text-parser.ts';

export const ALLOWED_TOOLS = ['list_custom_objects', 'get_custom_object'] as const;
export type AllowedTool = (typeof ALLOWED_TOOLS)[number];
export interface ToolResult { isError?: boolean; content?: Array<{ type: string; text?: string }>; structuredContent?: unknown }
export type ToolCaller = (tool: AllowedTool, args: Record<string, unknown>) => Promise<ToolResult>;

export interface FormattedTextOptions { environment: 'sandbox'; objects: Record<string, ObjectConfig>; env?: Record<string, string | undefined> }

export class FormattedTextMcpTransport implements NativeRecordTransport {
  readonly kind = 'formatted-text-mcp' as const;
  readonly productionApproved = false as const;
  private readonly objects: Record<string, ObjectConfig>;
  private readonly call: ToolCaller;
  constructor(call: ToolCaller, opts: FormattedTextOptions) {
    const env = opts.env ?? process.env;
    if (opts.environment !== 'sandbox') throw new NativeParseError('sandbox_only', 'environment must be "sandbox"');
    if (env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production' || (env.GS_ENVIRONMENT !== undefined && env.GS_ENVIRONMENT !== 'staging' && env.GS_ENVIRONMENT !== 'sandbox'))
      throw new NativeParseError('sandbox_only', 'refusing to run in a production-like process');
    this.objects = opts.objects;
    this.call = async (tool, args) => {                                 // runtime allowlist, independent of the type system
      if (!(ALLOWED_TOOLS as readonly string[]).includes(tool)) throw new NativeParseError('blocked_tool', String(tool));
      return call(tool, args);
    };
  }
  private cfg(key: string): ObjectConfig { const c = this.objects[key]; if (!c) throw new NativeParseError('bad_request', `unknown object ${key}`); return c; }
  private textOf(res: ToolResult): string {
    if (res.structuredContent !== undefined) throw new NativeParseError('structured_content_unsupported', 'use a structured transport');
    const blocks = res.content ?? [];
    if (blocks.length !== 1 || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string') throw new NativeParseError('unexpected_format', 'expected exactly one text block');
    return blocks[0].text;                                              // isError responses are also text: the parser turns "Error:" into remote_error
  }
  async list(q: ListQuery): Promise<RawPage> {
    const o = this.cfg(q.objectKey);
    const limit = Math.min(100, Math.max(1, Math.trunc(q.limit ?? 25)));
    const args: Record<string, unknown> = { object: o.argName, limit };
    if (q.filters?.length) {
      const conditions: Record<string, string> = {};
      for (const f of q.filters) {
        if (!o.fieldKeys.includes(f.field)) throw new NativeParseError('bad_request', `filter field not in schema: ${f.field}`);
        if (!UUID_RE.test(f.equals) && !/^[A-Za-z0-9._:-]{1,64}$/.test(f.equals)) throw new NativeParseError('bad_request', 'filter value must be a UUID or a simple id');
        if (f.field in conditions) throw new NativeParseError('bad_request', 'duplicate filter field');
        conditions[f.field] = f.equals;
      }
      args.conditions = conditions;
    }
    if (q.cursor) { if (!/^[A-Za-z0-9+/_=-]{8,4096}$/.test(q.cursor)) throw new NativeParseError('bad_cursor', 'caller cursor'); args.cursor = q.cursor; }
    const res = await this.call('list_custom_objects', args);
    return parseListText(this.textOf(res), o, { continuation: !!q.cursor, limit });
  }
  async get(objectKey: string, id: string): Promise<RawNativeRecord> {
    const o = this.cfg(objectKey);
    if (!UUID_RE.test(id)) throw new NativeParseError('bad_uuid', 'get requires a native UUID, never a name');
    const res = await this.call('get_custom_object', { object: o.argName, record: id.toLowerCase() });
    return parseDetailText(this.textOf(res), o, { expectId: id });
  }
}
