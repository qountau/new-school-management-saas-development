import { WifiOff } from "lucide-react";

// Static and public on purpose: the service worker precaches this page. It contains no school data.
export default function OfflinePage() {
  return (
    <main className="grid min-h-dvh place-items-center px-6">
      <div className="max-w-md text-center">
        <span className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-sage text-brand"><WifiOff className="size-6" aria-hidden /></span>
        <h1 className="text-[24px]">You are offline · Huna mtandao</h1>
        <p className="mt-2 text-muted">School records are never stored on this device. Reconnect to continue.</p>
        <p className="mt-1 text-muted">Taarifa za shule hazihifadhiwi kwenye kifaa hiki. Unganisha mtandao ili uendelee.</p>
      </div>
    </main>
  );
}

