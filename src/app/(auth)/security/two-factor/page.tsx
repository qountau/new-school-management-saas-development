"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type Enrollment = { totpURI: string; backupCodes: string[] };
export default function EnrollTwoFactorPage() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [error, setError] = useState("");
  async function enable(e: React.FormEvent) {
    e.preventDefault(); setError("");
    const res = await fetch("/api/auth/two-factor/enable", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
    if (!res.ok) return setError("Password confirmation failed.");
    setEnrollment(await res.json() as Enrollment); setPassword("");
  }
  async function confirm(e: React.FormEvent) {
    e.preventDefault(); setError("");
    const res = await fetch("/api/auth/two-factor/verify-totp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, trustDevice: false }) });
    if (!res.ok) return setError("The authenticator code is invalid.");
    router.replace("/platform"); router.refresh();
  }
  return <main className="mx-auto max-w-xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Secure your administrator account</h1>
    {!enrollment ? <form onSubmit={enable} className="space-y-4">
      <p>Platform administrators must use TOTP two-factor authentication. Confirm your password to begin.</p>
      <input className="w-full rounded border p-3" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
      {error && <p className="text-red-700">{error}</p>}
      <button className="rounded bg-slate-900 p-3 text-white">Start enrollment</button>
    </form> : <form onSubmit={confirm} className="space-y-4">
      <p>Add this TOTP URI to your authenticator, then enter its six-digit code:</p>
      <code className="block break-all rounded bg-slate-100 p-3">{enrollment.totpURI}</code>
      <p className="font-semibold">Save these one-use recovery codes offline before continuing:</p>
      <pre className="rounded bg-slate-100 p-3">{enrollment.backupCodes.join("\n")}</pre>
      <input className="w-full rounded border p-3" value={code} onChange={(e) => setCode(e.target.value.trim())} autoComplete="one-time-code" required />
      {error && <p className="text-red-700">{error}</p>}
      <button className="rounded bg-slate-900 p-3 text-white">Verify and continue</button>
    </form>}
  </main>;
}
