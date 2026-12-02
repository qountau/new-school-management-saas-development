import { NextRequest, NextResponse } from "next/server";
import { bearerMatches } from "@/lib/payments/bearer";
import { storage } from "@/lib/storage/r2";
import { pool } from "@/db";

export const dynamic = "force-dynamic";

/**
 * R2 Orphan Cleanup Cron Job
 * 
 * Identifies and removes orphaned objects from R2 storage:
 * - Objects uploaded but not recorded in database (upload succeeded, DB insert failed)
 * - Objects older than 24 hours with no database reference
 * 
 * Schedule: Daily at 4:00 AM (via vercel.json)
 * 
 * Safety:
 * - Only deletes objects older than 24 hours (grace period)
 * - Logs all deletions for audit trail
 * - Dry-run mode available for testing
 */
export async function POST(req: NextRequest) {
  // Authenticate
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 503 });
  }
  if (!bearerMatches(req.headers.get("authorization"), secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = req.nextUrl.searchParams.get("dry_run") === "true";
  const gracePeriodHours = parseInt(req.nextUrl.searchParams.get("grace_hours") ?? "24", 10);

  try {
    console.log(`[R2 Cleanup] Starting ${dryRun ? "DRY RUN " : ""}cleanup (grace period: ${gracePeriodHours}h)`);

    // List all objects in R2
    const objects = await storage.list("uploads/");
    console.log(`[R2 Cleanup] Found ${objects.length} objects in R2`);

    // Get all referenced paths from database
    const dbFiles = await pool.query<{ path: string }>(
      "SELECT DISTINCT path FROM files WHERE path IS NOT NULL"
    );
    const dbPaths = new Set(dbFiles.rows.map(r => r.path));
    console.log(`[R2 Cleanup] Found ${dbPaths.size} files referenced in database`);

    // Identify orphans
    const cutoffTime = new Date(Date.now() - gracePeriodHours * 60 * 60 * 1000);
    const orphans = objects.filter((obj: { key: string; size: number; lastModified: Date }) => {
      // Skip if referenced in database
      if (dbPaths.has(obj.key)) return false;
      
      // Skip if newer than grace period
      if (obj.lastModified > cutoffTime) return false;
      
      return true;
    });

    console.log(`[R2 Cleanup] Identified ${orphans.length} orphaned objects`);

    if (orphans.length === 0) {
      return NextResponse.json({
        success: true,
        dry_run: dryRun,
        orphans_found: 0,
        orphans_deleted: 0,
        message: "No orphaned objects found",
      });
    }

    // Delete orphans (or log in dry-run mode)
    let deleted = 0;
    const errors: string[] = [];

    for (const orphan of orphans) {
      try {
        if (dryRun) {
          console.log(`[R2 Cleanup] DRY RUN: Would delete ${orphan.key} (last modified: ${orphan.lastModified.toISOString()})`);
        } else {
          await storage.remove(orphan.key);
          console.log(`[R2 Cleanup] Deleted ${orphan.key}`);
        }
        deleted++;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[R2 Cleanup] Failed to delete ${orphan.key}:`, errMsg);
        errors.push(`${orphan.key}: ${errMsg}`);
      }
    }

    const result = {
      success: errors.length === 0,
      dry_run: dryRun,
      orphans_found: orphans.length,
      orphans_deleted: deleted,
      errors: errors.length > 0 ? errors : undefined,
      grace_period_hours: gracePeriodHours,
      timestamp: new Date().toISOString(),
    };

    console.log(`[R2 Cleanup] Completed: ${deleted}/${orphans.length} objects ${dryRun ? "would be " : ""}deleted`);

    return NextResponse.json(result, { status: errors.length > 0 ? 207 : 200 });
  } catch (error) {
    console.error("[R2 Cleanup] Fatal error:", error);
    return NextResponse.json(
      { 
        error: "Cleanup failed",
        message: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
