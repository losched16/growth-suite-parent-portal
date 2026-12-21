import Link from 'next/link';
export default function NotFound() {
  return (
    <div data-testid="not-found" className="rounded-xl border bg-white p-8 text-center">
      <h1 className="text-xl font-semibold">We couldn’t find that page</h1>
      <p className="mt-2 text-sm text-slate-600">The child or enrollment you asked for doesn’t exist, or isn’t linked to your account.</p>
      <Link href="/enrollment-demo" className="mt-4 inline-block text-sm underline">Back to your children</Link>
    </div>
  );
}
