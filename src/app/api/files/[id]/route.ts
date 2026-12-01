import { NextRequest, NextResponse } from "next/server";
import { downloadUrl } from "@/dal/files";
import { requireSchool } from "@/lib/context";

export const dynamic = "force-dynamic";

/**
 * Opens one file. The bucket is private: this route checks that the signed-in user belongs to the school that owns
 * the file and may view documents, then redirects to a link that works for 60 seconds.
 * ?inline=1 shows images and PDFs in the browser; the default is a download.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSchool("documents.view"); // sends signed-out users to /login
  const { id } = await params;
  const inline = req.nextUrl.searchParams.get("inline") === "1";
  let url: string | null = null;
  try {
    url = await downloadUrl(ctx, id, inline);
  } catch (e) {
    if ((e as { code?: string }).code === "55000") return NextResponse.json({ error: "File storage is not configured" }, { status: 503 });
    throw e;
  }
  if (!url) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return new NextResponse(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
