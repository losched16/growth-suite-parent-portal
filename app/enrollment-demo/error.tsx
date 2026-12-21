'use client';
export default function ErrorState({ reset }: { error: Error; reset: () => void }) {
  return (
    <div data-testid="error-state" role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-6">
      <h2 className="font-semibold text-rose-900">We couldn’t load this page</h2>
      <p className="mt-1 text-sm text-rose-800">Something went wrong on our side. Your information is safe. Please try again, or contact the school office if it keeps happening.</p>
      <button onClick={reset} className="mt-4 rounded-lg bg-rose-700 px-4 py-2 text-sm font-medium text-white">Try again</button>
    </div>
  );
}
