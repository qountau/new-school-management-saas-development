"use client";

import { useState, useTransition } from "react";
import { Copy, Link as LinkIcon } from "lucide-react";
import { generateInvitationLinkAction } from "@/app/(app)/students/actions";
import type { ActionState } from "@/lib/action-types";

/**
 * Staff hand this single-use link to the parent (until SMS delivery works).
 * The link is shown exactly once; only the token hash is stored.
 */
export function GenerateInviteButton({ guardianId, studentId }: { guardianId: string; studentId: string }) {
  const [isPending, startTransition] = useTransition();
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function generate() {
    setError(null);
    startTransition(async () => {
      const fd = new FormData();
      fd.append("guardian_id", guardianId);
      fd.append("student_id", studentId);
      const res = await generateInvitationLinkAction({} as ActionState, fd);
      if (res?.ok && res.message) {
        setLink(`${window.location.origin}/claim?token=${encodeURIComponent(res.message)}`);
      } else {
        setError("Could not generate the link. Check your permissions and try again.");
      }
    });
  }

  if (link) {
    return (
      <div className="flex items-center gap-2 rounded-md bg-emerald-50 px-2 py-1 border border-emerald-200">
        <span className="text-xs text-emerald-800 font-medium truncate max-w-[170px]" title={link}>{link}</span>
        <button
          onClick={() => navigator.clipboard.writeText(link)}
          className="text-emerald-700 hover:text-emerald-900"
          title="Copy link"
        >
          <Copy className="size-4" />
        </button>
      </div>
    );
  }

  return (
    <button onClick={generate} disabled={isPending} className="btn btn-sm btn-secondary" title="Generates a single-use invitation link (valid 14 days)">
      <LinkIcon className="size-4 mr-1" />
      {isPending ? "Generating..." : error ? "Try Again" : "Invite to Portal"}
    </button>
  );
}
