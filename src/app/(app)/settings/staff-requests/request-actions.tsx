"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { approveStaffRequest, rejectStaffRequest } from "./actions";

export function StaffRequestActions({ requestId }: { requestId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  function approve() {
    setError(null);
    start(async () => {
      try {
        const result = await approveStaffRequest(requestId);
        if (!result.ok) setError(result.message ?? "Could not approve.");
        else router.refresh();
      } catch {
        setError("Could not approve.");
      }
    });
  }

  function reject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    start(async () => {
      try {
        const result = await rejectStaffRequest(requestId, reason);
        if (!result.ok) setError(result.message ?? "Could not reject.");
        else { setRejecting(false); router.refresh(); }
      } catch {
        setError("Could not reject.");
      }
    });
  }

  if (rejecting) {
    return (
      <form onSubmit={reject} className="flex flex-col items-end gap-2">
        <label htmlFor={`reject-reason-${requestId}`} className="text-xs font-medium text-neutral-700">
          Rejection reason (required)
        </label>
        <input
          id={`reject-reason-${requestId}`}
          name="reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Enter 3 to 300 characters"
          required
          minLength={3}
          maxLength={300}
          className="w-56 rounded-md border border-neutral-300 px-2 py-1 text-sm"
        />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setRejecting(false)}
            disabled={pending}
            className="rounded-md border border-neutral-300 px-3 py-1 text-sm"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={pending}
            className="rounded-md bg-rose-600 px-3 py-1 text-sm text-white disabled:opacity-60"
          >
            {pending ? "Rejecting…" : "Confirm reject"}
          </button>
        </div>
        {error && <p className="text-xs text-rose-700">{error}</p>}
      </form>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-2">
        <button
          onClick={() => setRejecting(true)}
          disabled={pending}
          className="rounded-md border border-neutral-300 px-3 py-1 text-sm"
        >
          Reject
        </button>
        <button
          onClick={approve}
          disabled={pending}
          className="rounded-md bg-neutral-900 px-3 py-1 text-sm text-white disabled:opacity-60"
        >
          {pending ? "Approving…" : "Approve"}
        </button>
      </div>
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}