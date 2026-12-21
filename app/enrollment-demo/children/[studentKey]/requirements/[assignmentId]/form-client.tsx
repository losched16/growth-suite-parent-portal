'use client';
// Thin presentational renderer over the AdaptedBlock[] produced by the EXISTING native-form adapter (lib/votel/form-adapter.ts).
// It renders what the adapter produced; it holds no student identity and trusts nothing: the server re-validates every value.
import { useActionState } from 'react';
import NativeFormBlocks, { type UiBlock, type UiPrefill, type UiRules } from '@/components/native-form/NativeFormBlocks';

export type { UiBlock, UiPrefill };
export interface FormState { error?: string; fieldErrors?: Record<string, string>; values?: Record<string, string>; saved?: boolean }
type Act = (prev: FormState, fd: FormData) => Promise<FormState>;

export default function NativeFormClient(p: { blocks: UiBlock[]; prefill: Record<string, UiPrefill>; values: Record<string, string>; token: string; submit: Act; save: Act; attempt: number; defaults?: Record<string, string>; rules?: UiRules | null }) {
  const [s, run, pending] = useActionState(p.submit, {} as FormState);
  const [sv, runSave, savePending] = useActionState(p.save, {} as FormState);
  return (
    <form action={run} className="space-y-4" data-testid="native-form" noValidate>
      <input type="hidden" name="formToken" value={p.token} />
      {s.error && <div role="alert" data-testid="form-error" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{s.error}</div>}
      {sv.saved && !s.error && <div role="status" data-testid="draft-saved" className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">Progress saved. You can come back and finish later.</div>}
      <NativeFormBlocks key={JSON.stringify(s.values ?? sv.values ?? {})} blocks={p.blocks} prefill={p.prefill} initial={{ ...p.values, ...(sv.values ?? {}), ...(s.values ?? {}) }} defaults={p.defaults} rules={p.rules} fieldErrors={s.fieldErrors} />
      <div className="flex flex-wrap items-center gap-3 pt-2">
        <button disabled={pending} data-testid="submit-form" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60">{pending ? 'Submitting…' : p.attempt > 1 ? 'Resubmit' : 'Submit'}</button>
        <button type="submit" formAction={runSave} disabled={savePending} data-testid="save-draft" className="rounded-lg border px-4 py-2 text-sm">{savePending ? 'Saving…' : 'Save and finish later'}</button>
      </div>
    </form>
  );
}
