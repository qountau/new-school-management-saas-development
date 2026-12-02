import { NextResponse } from "next/server";
import { pool } from "@/db";

export const dynamic = "force-dynamic";

/**
 * Enhanced Health Check Endpoint
 * 
 * Provides comprehensive health status including:
 * - Database connectivity
 * - Critical environment variables
 * - Service dependencies
 * - Basic metrics
 * 
 * Returns:
 * - 200: All systems operational
 * - 503: Degraded service (some checks failed)
 * - 500: Critical failure
 */
export async function GET() {
  const checks: Record<string, { status: "ok" | "error" | "warning"; message?: string; latency_ms?: number }> = {};
  let overallStatus: "healthy" | "degraded" | "unhealthy" = "healthy";

  // Check 1: Database connectivity
  const dbStart = Date.now();
  try {
    await pool.query("SELECT 1");
    checks.database = { 
      status: "ok", 
      latency_ms: Date.now() - dbStart 
    };
  } catch (error) {
    checks.database = { 
      status: "error", 
      message: error instanceof Error ? error.message : "Connection failed",
      latency_ms: Date.now() - dbStart 
    };
    overallStatus = "unhealthy";
  }

  // Check 2: Critical environment variables
  const requiredEnvVars = [
    "DATABASE_URL",
    "AUTH_DATABASE_URL",
    "BETTER_AUTH_SECRET",
    "APP_URL",
  ];

  const missingEnvVars = requiredEnvVars.filter(v => !process.env[v]);
  if (missingEnvVars.length > 0) {
    checks.environment = {
      status: "error",
      message: `Missing: ${missingEnvVars.join(", ")}`,
    };
    overallStatus = "unhealthy";
  } else {
    checks.environment = { status: "ok" };
  }

  // Check 3: Payment provider configuration (optional but important)
  const paymentConfigured = !!(
    process.env.AZAMPAY_APP_NAME &&
    process.env.AZAMPAY_CLIENT_ID &&
    process.env.AZAMPAY_CLIENT_SECRET &&
    process.env.AZAMPAY_API_KEY
  );
  checks.payment_provider = paymentConfigured 
    ? { status: "ok" }
    : { status: "warning", message: "AzamPay not configured" };

  // Check 4: R2 storage configuration (optional)
  const r2Configured = !!(
    process.env.R2_ACCOUNT_ID &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET
  );
  checks.storage = r2Configured
    ? { status: "ok" }
    : { status: "warning", message: "R2 not configured" };

  // Check 5: SMS provider configuration (optional)
  const smsConfigured = !!(
    process.env.BEEM_API_KEY &&
    process.env.BEEM_SECRET_KEY
  );
  checks.sms_provider = smsConfigured
    ? { status: "ok" }
    : { status: "warning", message: "Beem SMS not configured" };

  // Check 6: Database pool status
  try {
    const poolStats = {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
    };
    
    if (poolStats.waiting > 10) {
      checks.database_pool = {
        status: "warning",
        message: `High wait count: ${poolStats.waiting}`,
      };
      if (overallStatus === "healthy") overallStatus = "degraded";
    } else {
      checks.database_pool = { status: "ok" };
    }
  } catch (error) {
    checks.database_pool = {
      status: "error",
      message: "Failed to get pool stats",
    };
  }

  // Determine overall status
  const hasErrors = Object.values(checks).some(c => c.status === "error");
  const hasWarnings = Object.values(checks).some(c => c.status === "warning");

  if (hasErrors) {
    overallStatus = "unhealthy";
  } else if (hasWarnings && overallStatus === "healthy") {
    overallStatus = "degraded";
  }

  const response = {
    status: overallStatus,
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
    checks,
    version: process.env.npm_package_version || "unknown",
    environment: process.env.NODE_ENV || "unknown",
  };

  const statusCode = overallStatus === "unhealthy" ? 503 : 200;

  return NextResponse.json(response, { 
    status: statusCode,
    headers: {
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "X-Health-Status": overallStatus,
    },
  });
}
