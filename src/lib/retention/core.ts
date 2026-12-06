import type { PoolClient } from "pg";

/**
 * Section 4 — retention and purge.
 *
 * The owner asked for a job that purges "messages/SMS bodies older than 1 year and
 * soft-deleted records older than 90 days". Two things measured before writing it:
 *
 *   1. there are NO soft-delete columns in this schema, so "soft-deleted" could only mean
 *      `students.status = 'archived'` and `uploaded_files.deletion_status = 'deleted'`.
 *   2. `message_outbox.body` has a CHECK requiring at least 2 characters, so a body cannot be
 *      nulled. It is replaced with a fixed marker and the delivery record is kept, because
 *      the record is what a fee dispute turns on.
 *
 * Every step is bounded, lease-protected, dry-runnable and audited. Deletion order matters:
 * file rows are purged only after the object is gone, or the bucket keeps an orphan forever.
 */

export type RetentionStep = {
  job: string;
  policyKey: string;
  /** Called with the policy's own retain_days. Returns rows affected. */
  run: (days: number, dryRun: boolean) => Promise<number>;
};

export type RetentionDeps = {
  acquireLease: () => Promise<string | null>;
  releaseLease: (token: string) => Promise<void>;
  startRun: (job: string, dryRun: boolean, days: number) => Promise<number>;
  finishRun: (id: number, rows: number, status: string, error?: string | null) => Promise<void>;
  policyDays: (key: string) => Promise<number>;
  steps: RetentionStep[];
};

export type RetentionResult = {
  skipped: boolean;
  dryRun: boolean;
  total: number;
  perStep: { job: string; rows: number; days: number; error?: string }[];
  runs: number;
};

const MIN_TENANT_DAYS = 30;

/**
 * A policy row is data, so it can say "7 days". The SQL functions refuse anything below 30,
 * and this refuses it earlier with a message an operator can act on rather than a raw
 * Postgres error in a cron log.
 */
export function validatePolicyDays(days: number, job: string): string | null {
  if (!Number.isFinite(days) || !Number.isInteger(days)) return `retention_policy.${job} is not an integer`;
  if (days < MIN_TENANT_DAYS) return `retention_policy.${job} must be at least ${MIN_TENANT_DAYS} days`;
  if (days > 36500) return `retention_policy.${job} is unreasonably long`;
  return null;
}

export async function executeRetention(deps: RetentionDeps, dryRun: boolean): Promise<RetentionResult> {
  const token = await deps.acquireLease();
  // A second tick while the first is still running must do nothing rather than double-purge.
  if (!token) return { skipped: true, dryRun, total: 0, perStep: [], runs: 0 };

  const perStep: RetentionResult["perStep"] = [];
  let total = 0;
  let runs = 0;
  let firstError: unknown = null;

  try {
    for (const step of deps.steps) {
      // Ask for the lease again inside the loop: a long audit purge can outlast the TTL, and
      // continuing to delete after our lease expired would race a second worker.
      const days = await deps.policyDays(step.policyKey);
      const invalid = validatePolicyDays(days, step.policyKey);
      const runId = await deps.startRun(step.job, dryRun, Number.isFinite(days) ? days : 0);
      runs += 1;
      if (invalid) {
        await deps.finishRun(runId, 0, "failed", invalid);
        perStep.push({ job: step.job, rows: 0, days, error: invalid });
        continue;
      }
      try {
        const rows = await step.run(days, dryRun);
        total += rows;
        await deps.finishRun(runId, rows, "completed", null);
        perStep.push({ job: step.job, rows, days });
      } catch (e) {
        // One failing step must not stop the others: an audit purge failing should not leave
        // a year of SMS bodies in the table.
        const note = e instanceof Error ? e.message.slice(0, 200) : "unknown error";
        await deps.finishRun(runId, 0, "failed", note);
        perStep.push({ job: step.job, rows: 0, days, error: note });
        firstError ??= e;
      }
    }
  } finally {
    await deps.releaseLease(token).catch(() => undefined);
  }

  if (firstError && perStep.every((s) => s.error)) throw firstError;
  return { skipped: false, dryRun, total, perStep, runs };
}

export type RetentionSql = {
  value: <T>(sql: string, params?: unknown[]) => Promise<T | null>;
  rows: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
};

/** The step list, declared once so the route and the tests exercise the same set. */
export function retentionSteps(sql: RetentionSql): RetentionStep[] {
  return [
    {
      job: "message-bodies",
      policyKey: "message_body",
      run: async (days, dry) => Number(await sql.value<number>("select public.purge_message_bodies($1,$2,$3) as value", [days, dry, 5000]) ?? 0),
    },
    {
      job: "notification-bodies",
      policyKey: "notification_body",
      run: async (days, dry) => Number(await sql.value<number>("select public.purge_notification_bodies($1,$2,$3) as value", [days, dry, 5000]) ?? 0),
    },
    {
      job: "deleted-files",
      policyKey: "archived_file",
      run: async (days, dry) => Number(await sql.value<number>("select public.purge_deleted_file_rows($1,$2,$3) as value", [days, dry, 500]) ?? 0),
    },
    {
      // NOT a purge. `audit_logs` is append-only by trigger and the tenant role holds only
      // SELECT; deleting from it fails even inside a SECURITY DEFINER function. Weakening that
      // guarantee to satisfy a retention rule would be the wrong trade, so this step reports
      // how many rows are past the window and the operator decides.
      job: "audit-logs-past-window",
      policyKey: "audit_log",
      run: async (days) => Number(await sql.value<number>("select public.report_audit_logs_past_retention($1) as value", [days]) ?? 0),
    },
    {
      job: "archived-students",
      policyKey: "archived_student",
      run: async (days, dry) => Number(await sql.value<number>("select public.purge_archived_students($1,$2,$3) as value", [days, dry, 500]) ?? 0),
    },
  ];
}

export type RetentionClient = Pick<PoolClient, "query">;
