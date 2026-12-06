import "server-only";
import { redirect } from "next/navigation";
import { can as contextCan, type SchoolCtx } from "@/lib/context";

export const can = contextCan;

/** Application-level permission check. RLS is a second, independent layer behind it. */
export function need(ctx: SchoolCtx, perm: string | readonly string[]): void {
  if (!can(ctx, perm)) redirect("/forbidden");
}

export const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
export const isUuid = (v: string | undefined | null): v is string => !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

