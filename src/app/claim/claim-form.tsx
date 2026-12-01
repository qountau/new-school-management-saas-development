"use client";

import { useActionState } from "react";
import { claimInvitationAction } from "@/app/(app)/students/actions";
import { useT } from "@/lib/i18n/client";
import type { ActionState } from "@/lib/action-types";
import type { Key } from "@/lib/i18n";

export function ClaimForm({ initialToken }: { initialToken: string }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(claimInvitationAction, {} as ActionState);
  const t = useT();

  return (
    <form action={action} className="space-y-4">
      <label className="block">
        <span className="text-sm font-medium text-slate-700">Invitation Code</span>
        <input
          name="token"
          defaultValue={initialToken}
          required
          placeholder="gi_…"
          className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
        />
      </label>

      {state && !state.ok && (
        <p className="text-sm text-rose-600">{state.message ?? (state.messageKey ? t(state.messageKey as Key) : t("err.generic"))}</p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
      >
        {pending ? "Linking Child..." : "Link Child"}
      </button>
    </form>
  );
}
