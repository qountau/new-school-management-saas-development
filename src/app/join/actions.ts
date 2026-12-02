"use server";

import { z } from "zod";
import { one, withUser } from "@/lib/db";
import { requireUser } from "@/lib/context";
import { STAFF_JOIN_ROLE_KEYS, staffJoinErrorMessage } from "@/lib/staff-onboarding";

const schema = z.object({
  invite_code: z.string().trim().min(4).max(32),
  full_name:   z.string().trim().min(2).max(160),
  phone:       z.string().trim().max(32).optional().or(z.literal("")),
  role:        z.enum(STAFF_JOIN_ROLE_KEYS),
});

export type JoinState = { ok?: boolean; requestId?: string; message?: string; ts?: number };

export async function submitJoinRequest(_p: JoinState, fd: FormData): Promise<JoinState> {
  const ctx = await requireUser();
  const parsed = schema.safeParse(Object.fromEntries(fd));
  if (!parsed.success) {
    return { ok: false, message: "Please check the form fields and try again.", ts: Date.now() };
  }
  
  try {
    const requestId = await withUser(ctx.userId, async (db) => {
      const r = await one<{ request_id: string }>(db,
        "select public.request_staff_registration($1,$2,$3,$4) as request_id", [
        parsed.data.invite_code.trim().toUpperCase(),
        parsed.data.full_name,
        parsed.data.phone || null,
        parsed.data.role,
      ]);
      return r?.request_id;
    });

    if (!requestId) return { ok: false, message: "Could not submit the request. Please try again later.", ts: Date.now() };
    return { ok: true, requestId, message: "Request sent. An authorized school administrator will review it.", ts: Date.now() };
  } catch (error: unknown) {
    return { ok: false, message: staffJoinErrorMessage(error), ts: Date.now() };
  }
}