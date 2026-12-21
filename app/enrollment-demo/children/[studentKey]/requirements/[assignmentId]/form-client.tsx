'use client';
// Thin presentational renderer over the AdaptedBlock[] produced by the EXISTING native-form adapter (lib/votel/form-adapter.ts).
// It renders what the adapter produced; it holds no student identity and trusts nothing: the server re-validates every value.
import { useActionState } from 'react';

export interface Opt { value: string; label: string }
export interface UiBlock { type: string; key?: string; label?: string; text?: string; description?: string; required?: boolean; help?: string; options?: Opt[]; width?: string }
export interface UiPrefill { value: string; locked: boolean }
export interface FormState { error?: string; fieldErrors?: Record<string, string>; values?: Record<string, string>; saved?: boolean }
type Act = (prev: FormState, fd: FormData) => Promise<FormState>;

export default function NativeFormClient(p: { blocks: UiBlock[]; prefill: Record<string, UiPrefill>; values: Record<string, string>; token: string; submit: Act; save: Act; attempt: number }) {
  const [s, run, pending] = useActionState(p.submit, {} as FormState);
  const [sv, runSave, savePending] = useActionState(p.save, {} as FormState);
  const cur = (k: string) => s.values?.[k] ?? sv.values?.[k] ?? p.values[k] ?? p.prefill[k]?.value ?? '';
  return (
    <form action={run} className="space-y-4" data-testid="native-form" noValidate>
      <input type="hidden" name="formToken" value={p.token} />
      {s.error && <div role="alert" data-testid="form-error" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{s.error}</div>}
      {sv.saved && !s.error && <div role="status" data-testid="draft-saved" className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">Progress saved. You can come back and finish later.</div>}
      <div key={JSON.stringify(s.values ?? sv.values ?? {})} className="space-y-4">
      {p.blocks.map((b, i) => {
        if (b.type === 'section') return <div key={i} className="border-t pt-3"><h2 className="font-semibold">{b.label}</h2>{b.description && <p className="text-sm text-slate-600">{b.description}</p>}</div>;
        if (b.type === 'paragraph' || b.type === 'header') return <p key={i} data-testid="static-text" className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700">{b.text ?? b.label}</p>;
        if (!b.key) return null;
        const k = b.key, locked = !!p.prefill[k]?.locked, err = s.fieldErrors?.[k];
        const lab = <span className="font-medium">{b.label}{b.required && ' *'}{locked && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-normal text-slate-600">set by school</span>}</span>;
        const cls = `mt-1 block w-full rounded-lg border px-3 py-2 ${locked ? 'bg-slate-100 text-slate-700' : ''}`;
        return (
          <div key={k} data-testid={`field-${k}`}>
            {b.type === 'checkbox'
              ? <label className="flex items-start gap-2 text-sm"><input type="checkbox" name={k} value="true" defaultChecked={cur(k) === 'true'} className="mt-1" data-testid={`in-${k}`} /><span>{b.label}{b.required && ' *'}</span></label>
              : b.type === 'multi_checkbox'
                ? <fieldset className="text-sm"><legend className="font-medium">{b.label}{b.required && ' *'}</legend><div className="mt-1 flex flex-wrap gap-3">{b.options?.map((o) => <label key={o.value} className="flex items-center gap-1.5"><input type="checkbox" name={k} value={o.value} defaultChecked={cur(k).split(',').includes(o.value)} />{o.label}</label>)}</div></fieldset>
                : <label className="block text-sm">{lab}
                    {b.type === 'select' ? <select name={k} defaultValue={cur(k)} className={cls} data-testid={`in-${k}`}><option value="">Choose…</option>{b.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                      : b.type === 'textarea' ? <textarea name={k} defaultValue={cur(k)} rows={3} className={cls} data-testid={`in-${k}`} />
                      : <input name={k} type={b.type === 'date' ? 'date' : b.type === 'email' ? 'email' : b.type === 'tel' ? 'tel' : 'text'} defaultValue={cur(k)} readOnly={locked} aria-readonly={locked} className={cls} data-testid={`in-${k}`} />}
                  </label>}
            {b.help && <p className="mt-1 text-xs text-slate-500">{b.help}</p>}
            {err && <p data-testid={`err-${k}`} className="mt-1 text-sm text-rose-700">{err}</p>}
          </div>);
      })}
      </div>
      <div className="flex flex-wrap items-center gap-3 pt-2">
        <button disabled={pending} data-testid="submit-form" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60">{pending ? 'Submitting…' : p.attempt > 1 ? 'Resubmit' : 'Submit'}</button>
        <button type="submit" formAction={runSave} disabled={savePending} data-testid="save-draft" className="rounded-lg border px-4 py-2 text-sm">{savePending ? 'Saving…' : 'Save and finish later'}</button>
      </div>
    </form>
  );
}
