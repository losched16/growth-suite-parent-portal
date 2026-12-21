'use client';
// SHARED presentational renderer for adapted native-form blocks (S4). It is the browser half of the ONE rules engine
// (lib/native-forms/rules.ts): visibility is resolved here with the same `resolveVisibility` the server runs on submit, so
// what a guardian sees is what the server will validate. It holds no student identity and trusts nothing: a hidden field is
// simply not rendered (not submitted), and the server recomputes visibility and strips/validates regardless of this component.
//
// NOT a replacement for the legacy FormRenderer (app/(portal)/forms-v2/[slug]/FormRenderer.tsx), which is untouched and keeps
// serving live schools. See docs/votel/M2-S4-FORM-COMPATIBILITY.md for the remaining differences.
import { useMemo, useState } from 'react';
import { resolveVisibility, type RuleBlock, type RulePlan } from '@/lib/native-forms/rules';

export interface Opt { value: string; label: string }
export interface UiBlock { type: string; key?: string; label?: string; text?: string; description?: string; required?: boolean; help?: string; options?: Opt[]; width?: string }
export interface UiPrefill { value: string; locked: boolean }
export type UiRules = Pick<RulePlan, 'rules' | 'order'>;

export default function NativeFormBlocks(p: {
  blocks: UiBlock[]; prefill: Record<string, UiPrefill>; initial: Record<string, string>; defaults?: Record<string, string>;
  rules?: UiRules | null; fieldErrors?: Record<string, string>;
}) {
  // initial values: draft/last submission, else the school's locked prefill, else a configured DEFAULT (defaults are initial values only; the server never injects them)
  const start = useMemo(() => {
    const v: Record<string, string> = {};
    for (const b of p.blocks) if (b.key) v[b.key] = p.initial[b.key] ?? p.prefill[b.key]?.value ?? p.defaults?.[b.key] ?? '';
    for (const [k, x] of Object.entries(p.prefill)) if (x.locked) v[k] = x.value;          // locked values always win
    return v;
  }, [p.blocks, p.initial, p.prefill, p.defaults]);
  const [vals, setVals] = useState<Record<string, string>>(start);
  const set = (k: string, v: string) => setVals((o) => ({ ...o, [k]: v }));
  const inputs = useMemo(() => p.blocks.filter((b): b is UiBlock & { key: string } => !!b.key) as unknown as RuleBlock[], [p.blocks]);
  const visible = useMemo(() => (p.rules ? resolveVisibility(inputs, p.rules, vals).visible : null), [inputs, p.rules, vals]);
  const show = (k: string) => visible === null || visible.has(k);

  return (
    <div className="space-y-4" data-testid="native-blocks">
      {p.blocks.map((b, i) => {
        if (b.type === 'section') return <div key={i} className="border-t pt-3"><h2 className="font-semibold">{b.label}</h2>{b.description && <p className="text-sm text-slate-600">{b.description}</p>}</div>;
        if (b.type === 'paragraph' || b.type === 'header') return <p key={i} data-testid="static-text" className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700">{b.text ?? b.label}</p>;
        if (!b.key) return null;
        const k = b.key;
        if (!show(k)) return null;                                                      // hidden => not rendered => not submitted
        const locked = !!p.prefill[k]?.locked, err = p.fieldErrors?.[k], cur = vals[k] ?? '';
        const lab = <span className="font-medium">{b.label}{b.required && ' *'}{locked && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-normal text-slate-600">set by school</span>}</span>;
        const cls = `mt-1 block w-full rounded-lg border px-3 py-2 ${locked ? 'bg-slate-100 text-slate-700' : ''}`;
        return (
          <div key={k} data-testid={`field-${k}`}>
            {b.type === 'checkbox'
              ? <label className="flex items-start gap-2 text-sm"><input type="checkbox" name={k} value="true" checked={cur === 'true'} onChange={(e) => set(k, e.target.checked ? 'true' : '')} className="mt-1" data-testid={`in-${k}`} /><span>{b.label}{b.required && ' *'}</span></label>
              : b.type === 'multi_checkbox'
                ? <fieldset className="text-sm"><legend className="font-medium">{b.label}{b.required && ' *'}</legend><div className="mt-1 flex flex-wrap gap-3">{b.options?.map((o) => {
                    const on = cur.split(',').includes(o.value);
                    return <label key={o.value} className="flex items-center gap-1.5"><input type="checkbox" name={k} value={o.value} checked={on} onChange={(e) => set(k, (e.target.checked ? [...cur.split(',').filter(Boolean), o.value] : cur.split(',').filter((x) => x && x !== o.value)).join(','))} />{o.label}</label>;
                  })}</div></fieldset>
                : <label className="block text-sm">{lab}
                    {b.type === 'select' ? <select name={k} value={cur} onChange={(e) => set(k, e.target.value)} className={cls} data-testid={`in-${k}`}><option value="">Choose…</option>{b.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                      : b.type === 'textarea' ? <textarea name={k} value={cur} onChange={(e) => set(k, e.target.value)} rows={3} className={cls} data-testid={`in-${k}`} />
                      : <input name={k} type={b.type === 'date' ? 'date' : b.type === 'email' ? 'email' : b.type === 'tel' ? 'tel' : b.type === 'number' ? 'number' : 'text'} value={cur} onChange={(e) => set(k, e.target.value)} readOnly={locked} aria-readonly={locked} className={cls} data-testid={`in-${k}`} />}
                  </label>}
            {b.help && <p className="mt-1 text-xs text-slate-500">{b.help}</p>}
            {err && <p data-testid={`err-${k}`} className="mt-1 text-sm text-rose-700">{err}</p>}
          </div>);
      })}
    </div>
  );
}
