"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { parseForm, safe } from "@/lib/actions";
import { requireUser } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { slugify } from "@/lib/slug";
import { optEmail, optPhone, optText, text } from "@/lib/validation";
import { canProvisionSchool } from "@/lib/onboarding-policy";

const schema = z.object({
  name: text(2, 200),
  school_type: z.enum(["primary", "secondary", "combined"], { message: "v.required" }),
  slug: z.string().max(60, { message: "v.tooLong" }).optional(),
  registration_number: optText(60),
  region: optText(100),
  district: optText(100),
  address: optText(300),
  email: optEmail,
  phone: optPhone,
});

export async function registerSchool(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireUser();
    if (!await canProvisionSchool(ctx)) {
      return { ok: false, messageKey: "onb.inviteOnlyBody", ts: Date.now() };
    }
    const p = parseForm(schema, fd);
    if (!p.ok) return p.state;
    const d = p.data;
    const slug = slugify(d.slug && d.slug.length > 0 ? d.slug : d.name);
    if (slug.length < 3) return { ok: false, errors: { slug: "v.slug" }, messageKey: "err.fixFields", ts: Date.now() };

    // One atomic database function creates school, settings, campus, roles, owner membership and audit event.
    const row = await withUser(ctx.userId, (db) =>
      one<{ id: string }>(db, "select public.register_school($1,$2,$3,$4,$5,$6,$7,$8,$9) as id",
        [d.name, slug, d.school_type, d.registration_number ?? null, d.email ?? null, d.phone ?? null, d.region ?? null, d.district ?? null, d.address ?? null]),
    );
    if (!row) return { ok: false, messageKey: "err.generic", ts: Date.now() };
    (await cookies()).set("school_hint", row.id, {
      httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 365,
      secure: process.env.NODE_ENV === "production",
    });
    redirect("/dashboard");
  });
}

