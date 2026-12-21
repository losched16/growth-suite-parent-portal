export default function Loading() {
  return (
    <div data-testid="loading" aria-busy="true" className="space-y-4 animate-pulse">
      <div className="h-7 w-56 rounded bg-slate-200" />
      {[0, 1, 2].map((i) => <div key={i} className="h-24 rounded-xl bg-slate-200" />)}
      <span className="sr-only">Loading…</span>
    </div>
  );
}
