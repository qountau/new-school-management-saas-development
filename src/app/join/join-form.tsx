"use client";

import { useActionState } from "react";
import { submitJoinRequest, type JoinState } from "./actions";
import Link from "next/link";

const ROLES = [
  { value: "parent",           label: "Parent / Guardian" },
  { value: "teacher",          label: "Teacher" },
  { value: "administrator",    label: "School Administrator" },
  { value: "headmaster",       label: "Headmaster / Headmistress" },
  { value: "academic_officer", label: "Academic Officer" },
  { value: "accountant",       label: "Accountant / Bursar" },
  { value: "receptionist",     label: "Receptionist" },
] as const;

export function JoinForm({
  initialCode = "",
  defaultName = "",
  defaultPhone = "",
}: {
  initialCode?: string;
  defaultName?: string;
  defaultPhone?: string;
}) {
  const [state, action, pending] = useActionState<JoinState, FormData>(submitJoinRequest, {});

  return (
    <form action={action} className="space-y-4">
      <label className="block">
        <span className="text-sm font-medium">School invite code</span>
        <input
          name="invite_code"
          required
          defaultValue={initialCode}
          placeholder="e.g. 4F9K2A1B"
          className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm font-mono uppercase"
          autoComplete="off"
        />
      </label>

      <label className="block">
        <span className="text-sm font-medium">Your full name</span>
        <input name="full_name" required defaultValue={defaultName} className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm" />
      </label>

      <label className="block">
        <span className="text-sm font-medium">Phone (optional)</span>
        <input name="phone" defaultValue={defaultPhone} placeholder="+255 7xx xxx xxx" className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm" />
      </label>

      <label className="block">
        <span className="text-sm font-medium">Role you are requesting</span>
        <select name="role" required defaultValue="parent" className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm">
          {ROLES.map((r) => (
            <option key={r.value} value={r.value}>{r.label}</option>
          ))}
        </select>
        <span className="mt-1 block text-xs text-neutral-500">
          Parents join instantly. Staff requests need owner approval.
        </span>
      </label>

      {state?.message && (
        <div className={state.ok ? "rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800" : "rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800"}>
          {state.message}
          {state.isParent && (
            <div className="mt-2">
              <Link href="/dashboard" className="font-bold underline text-emerald-900">Go to Dashboard →</Link>
            </div>
          )}
        </div>
      )}

      <button type="submit" disabled={pending} className="w-full rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
        {pending ? "Sending…" : "Send request"}
      </button>
    </form>
  );
}