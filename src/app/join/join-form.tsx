"use client";

import { useActionState } from "react";
import { submitJoinRequest, type JoinState } from "./actions";
import Link from "next/link";
import { STAFF_JOIN_ROLES } from "@/lib/staff-onboarding";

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
        <select name="role" required defaultValue="teacher" className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm">
          {STAFF_JOIN_ROLES.map((role) => (
            <option key={role.value} value={role.value}>{role.label}</option>
          ))}
        </select>
        <span className="mt-1 block text-xs text-neutral-500">
          Staff requests remain pending until an authorized school administrator reviews them.
        </span>
      </label>

      <p className="rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-900">
        Parent or guardian? Use the student-specific secure link from the school on the <Link href="/claim" className="font-semibold underline">guardian invitation page</Link>. A staff invite code never grants access to a child.
      </p>

      {state?.message && (
        <div className={state.ok ? "rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800" : "rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800"}>
          {state.message}
        </div>
      )}

      <button type="submit" disabled={pending} className="w-full rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-60">
        {pending ? "Sending…" : "Send request"}
      </button>
    </form>
  );
}