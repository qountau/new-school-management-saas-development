"use server";

import { z } from "zod";
import { one, withUser } from "@/lib/db";
import { requireUser } from "@/lib/context";

const ROLE_ALLOWLIST = [
  "headmaster", "administrator", "academic_officer",
  "teacher", "accountant", "receptionist", "parent"
] as const;

const schema = z.object({
  invite_code: z.string().trim().min(4).max(32),
  full_name:   z.string().trim().min(2).max(160),
  phone:       z.string().trim().max(32).optional().or(z.literal("")),
  role:        z.enum(ROLE_ALLOWLIST),
});

export type JoinState = { ok?: boolean; isParent?: boolean; message?: string; ts?: number };

export async function submitJoinRequest(_p: JoinState, fd: FormData): Promise<JoinState> {
  const ctx = await requireUser();
  const parsed = schema.safeParse(Object.fromEntries(fd));
  if (!parsed.success) {
    return { ok: false, message: "Please check the form fields and try again.", ts: Date.now() };
  }
  
  try {
    const res = await withUser(ctx.userId, async (db) => {
      const r = await one<{ status: string }>(db, 
        "select public.request_staff_registration($1,$2,$3,$4) as status", [
        parsed.data.invite_code.trim().toUpperCase(),
        parsed.data.full_name,
        parsed.data.phone || null,
        parsed.data.role,
      ]);
      return r?.status;
    });

    if (res === 'approved') {
       return { ok: true, isParent: true, message: "Welcome! You have successfully joined the school.", ts: Date.now() };
    }

    return {
      ok: true,
      message: "Request sent. The school owner will review it shortly.",
      ts: Date.now(),
    };
  } catch (err: any) {
    const msg = String(err?.message ?? "Could not submit request.");
    const clean = msg.replace(/^error:\s*/i, "").split("\n")[0];
    return { ok: false, message: clean, ts: Date.now() };
  }
}