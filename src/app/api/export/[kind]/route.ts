import { NextResponse } from "next/server";
import { can, getCtx } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { toCsv } from "@/lib/csv";
import { EXPORTS, type ExportKind } from "@/dal/reports";

export const dynamic = "force-dynamic";

/** CSV export. The school and permissions come from the server session, never from the URL. */
export async function GET(_req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  const ctx = await getCtx();
  if (!ctx) return new NextResponse("Unauthorized", { status: 401 });
  if (!ctx.school || !ctx.settings) return new NextResponse("Forbidden", { status: 403 });
  // Section 3 F3: `kind in EXPORTS` walks the prototype chain, so `toString`,
  // `constructor`, `__proto__`, `hasOwnProperty` and `valueOf` all passed this
  // guard and then threw on the dereference below (500 instead of 404). Only an
  // own property of the export table is a real export kind.
  if (!Object.hasOwn(EXPORTS, kind)) return new NextResponse("Not found", { status: 404 });
  const def = EXPORTS[kind as ExportKind];
  if (!can(ctx, "reports.export") || !can(ctx, def.perm)) return new NextResponse("Forbidden", { status: 403 });

  try {
    const data = await withUser(ctx.userId, async (db) => {
      await db.query("select public.log_export($1,$2)", [ctx.school!.schoolId, kind]);
      return rows<Record<string, string | null>>(db, def.sql, [ctx.school!.schoolId]);
    });
    const csv = toCsv(def.headers, data.map((r) => def.headers.map((h) => r[h] ?? "")));
    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${kind}-${new Date().toISOString().slice(0, 10)}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    console.error("[export] failed", (e as { code?: string }).code ?? "no-code");
    return new NextResponse("Export failed", { status: 500 });
  }
}
