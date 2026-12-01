export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite">
      <div className="skeleton h-8 w-64" />
      <div className="skeleton mt-3 h-4 w-96 max-w-full" />
      <div className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-[104px] rounded-[12px]" />)}
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <div className="skeleton h-72 rounded-[12px] lg:col-span-2" />
        <div className="skeleton h-72 rounded-[12px]" />
      </div>
    </div>
  );
}

