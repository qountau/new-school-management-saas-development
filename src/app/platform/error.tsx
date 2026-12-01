"use client";
export default function PlatformError({ reset }: { error: Error; reset: () => void }) {
  return (
    <div role="alert" className="panel mx-auto max-w-md p-8 text-center">
      <h1 className="text-[20px]">Something went wrong</h1>
      <p className="mt-2 text-[14px] text-muted">The console could not load this page. Nothing was changed.</p>
      <button type="button" className="btn btn-primary mt-5" onClick={reset}>Try again</button>
    </div>
  );
}
