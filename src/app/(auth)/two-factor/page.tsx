"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function TwoFactorPage() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const [error, setError] = useState("");
  async function verify(e: React.FormEvent) {
    e.preventDefault(); setError("");
    const path = backup ? "/api/auth/two-factor/verify-backup-code" : "/api/auth/two-factor/verify-totp";
    const body = backup ? { code, trustDevice: false } : { code, trustDevice: false };
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) return setError("That code is invalid or expired.");
    router.replace("/dashboard"); router.refresh();
  }
  return <main className="mx-auto max-w-md space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Two-factor verification</h1>
    <p>Enter {backup ? "one unused recovery code" : "the six-digit code from your authenticator app"}.</p>
    <form onSubmit={verify} className="space-y-4">
      <input className="w-full rounded border p-3" value={code} onChange={(e) => setCode(e.target.value.trim())} autoComplete="one-time-code" required />
      {error && <p className="text-red-700">{error}</p>}
      <button className="w-full rounded bg-slate-900 p-3 text-white" type="submit">Verify securely</button>
    </form>
    <button className="underline" onClick={() => { setBackup(!backup); setCode(""); setError(""); }}>
      {backup ? "Use authenticator code" : "Use a recovery code"}
    </button>
  </main>;
}
