"use client";

import { useState, useTransition } from "react";
import { approveStaffRequest, rejectStaffRequest } from "./actions";

export function StaffRequestActions({ requestId }: { requestId: string }) {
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
      } catch {
        setError("Could not approve.");
      }
    });
  }

  function reject() {
    setError(null);
    start(async () => {
      try {
        const result = await rejectStaffRequest(requestId, reason);
        if (!result.ok) setError(result.message ?? "Could not reject.");
        else setRejecting(false);
      } catch {
        setError("Could not reject.");
      }
    });
  }

  if (rejecting) {
    return (
      <div className="flex flex-col items-end gap-2">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Reason (optional)"
          className="w-56 rounded-md border border-neutral-300 px-2 py-1 text-sm"
        />
        <div className="flex gap-2">
          <button
            onClick={() => setRejecting(false)}
            disabled={pending}
            className="rounded-md border border-neutral-300 px-3 py-1 text-sm"
          >
            Cancel
          </button>
          <button
            onClick={reject}
            disabled={pending}
            className="rounded-md bg-rose-600 px-3 py-1 text-sm text-white disabled:opacity-60"
          >
            {pending ? "Rejecting…" : "Confirm reject"}
          </button>
        </div>
        {error && <p className="text-xs text-rose-700">{error}</p>}
      </div>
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