"use client";

import { useActionState } from "react";
import { approveStaffRequest, rejectStaffRequest, type StaffReviewState } from "./actions";

const initialState: StaffReviewState = { ok: false };

export function StaffRequestActions({ requestId }: { requestId: string }) {
  const [approveState, approveAction, approving] = useActionState(approveStaffRequest, initialState);
  const [rejectState, rejectAction, rejecting] = useActionState(rejectStaffRequest, initialState);

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex items-start gap-2">
        <details className="group">
          <summary className="cursor-pointer list-none rounded-md border border-neutral-300 px-3 py-1 text-sm">Reject</summary>
          <form action={rejectAction} className="mt-2 flex flex-col items-end gap-2">
            <input type="hidden" name="requestId" value={requestId} />
            <label htmlFor={`reject-reason-${requestId}`} className="text-xs font-medium text-neutral-700">Rejection reason (required)</label>
            <input id={`reject-reason-${requestId}`} name="reason" placeholder="Enter 3 to 300 characters" required minLength={3} maxLength={300}
              className="w-56 rounded-md border border-neutral-300 px-2 py-1 text-sm" />
            <button type="submit" disabled={rejecting} className="rounded-md bg-rose-600 px-3 py-1 text-sm text-white disabled:opacity-60">
              {rejecting ? "Rejecting…" : "Confirm reject"}
            </button>
            {rejectState.message && <p role="alert" className="text-xs text-rose-700">{rejectState.message}</p>}
          </form>
        </details>
        <form action={approveAction}>
          <input type="hidden" name="requestId" value={requestId} />
          <button type="submit" disabled={approving} className="rounded-md bg-neutral-900 px-3 py-1 text-sm text-white disabled:opacity-60">
            {approving ? "Approving…" : "Approve"}
          </button>
        </form>
      </div>
      {approveState.message && <p role="alert" className="text-xs text-rose-700">{approveState.message}</p>}
    </div>
  );
}
