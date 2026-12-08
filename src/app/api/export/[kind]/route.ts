import { NextResponse } from "next/server";
import { can, getCtx } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { toCsv } from "@/lib/csv";
import { EXPORTS, EXPORT_ROW_CAP, type ExportKind } from "@/dal/reports";

export const dynamic = "force-dynamic";

/**
 * Every response from this route is a data response, including the refusals.
 *
 * MEASURED (Section 4): the 401/403/404/500 branches returned bare `new NextResponse(...)`
 * with no cache header, so `GET /api/export/students` answered 401 with no Cache-Control at
 * all. A shared proxy is then free to cache that URL. The success branch already set
 * no-store; this makes it a property of the route rather than of one branch, so a future
 * branch cannot forget it.
 */
const respond = (body: BodyInit | null, status: number, headers: Record<string, string> = {}) =>
  new NextResponse(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });

/** CSV export. The school and permissions come from the server session, never from the URL. */
export async function GET(_req: Request, { params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  const ctx = await getCtx();
  if (!ctx) return respond("Unauthorized", 401);
  if (!ctx.school || !ctx.settings) return respond("Forbidden", 403);
  // Section 3 F3: `kind in EXPORTS` walks the prototype chain, so `toString`,
  // `constructor`, `__proto__`, `hasOwnProperty` and `valueOf` all passed this
  // guard and then threw on the dereference below (500 instead of 404). Only an
  // own property of the export table is a real export kind.
  if (!Object.hasOwn(EXPORTS, kind)) return respond("Not found", 404);
  const def = EXPORTS[kind as ExportKind];
  if (!can(ctx, "reports.export") || !can(ctx, def.perm)) return respond("Forbidden", 403);

  try {
    const data = await withUser(ctx.userId, async (db) => {
      await db.query("select public.log_export($1,$2)", [ctx.school!.schoolId, kind]);
      return rows<Record<string, string | null>>(db, def.sql, [ctx.school!.schoolId]);
    });
    const csv = toCsv(def.headers, data.map((r) => def.headers.map((h) => r[h] ?? "")));
    // A truncated export must SAY it is truncated. Silently returning the first 50,000 rows of
    // 60,000 hands a finance officer a file they will total and trust (finding S6-06).
    const truncated = data.length >= EXPORT_ROW_CAP;
    const headers: Record<string, string> = {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${kind}-${new Date().toISOString().slice(0, 10)}.csv"`,
    };
    if (truncated) {
      headers["X-Export-Truncated"] = "true";
      headers["X-Export-Row-Cap"] = String(EXPORT_ROW_CAP);
    } else {
      headers["X-Export-Rows"] = String(data.length);
    }
    return respond(csv, 200, headers);
  } catch (e) {
    console.error("[export] failed", (e as { code?: string }).code ?? "no-code");
    return respond("Export failed", 500);
  }
}
