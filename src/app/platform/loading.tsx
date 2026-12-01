export default function Loading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading">
      <div className="h-8 w-56 animate-pulse rounded bg-sage" />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{[0, 1, 2, 3].map((i) => <div key={i} className="panel h-24 animate-pulse" />)}</div>
      <div className="panel h-64 animate-pulse" />
    </div>
  );
}
