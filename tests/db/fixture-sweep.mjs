/**
 * Section 6, cycle 17 — finding S6-25. One sweep for every table that carries a
 * school_id, used by every fixture that deletes a school.
 *
 * WHY THIS EXISTS. A test that ends with
 *
 *   await q("set local session_replication_role = replica");
 *   for (const t of ["students", "school_memberships"]) await q(`delete from public.${t} where school_id = $1`, [id]);
 *   await q("delete from public.schools where id = $1", [id]);
 *
 * looks like a clean sweep and is not one. Replica mode turns the foreign keys
 * off, so deleting the school succeeds while every table that was not in the
 * short list keeps its rows — 34 schools and ~350 rows leaked per full run when
 * this was measured, because a short list is always wrong eventually: a new
 * table is added and nobody remembers to add it here.
 *
 * The row that bites is school_plan_usage. It is a RUNNING COUNTER moved by
 * _adjust_capacity() on pupil insert/delete, not a figure derived from the pupil
 * rows, and _adjust_capacity's decrement is an UPDATE that matches nothing for a
 * school that has no usage row — so a leaked counter never comes back down. A
 * later fixture reusing a fixed school id inherits the total and dies in
 * before() with 54000 "Plan capacity limit reached": 9 unrelated tests red in
 * cycle 17, for a reason that had nothing to do with what they test.
 *
 * So: enumerate information_schema once, never a hand-written list.
 */

/** Every public table carrying a school_id, discovered rather than listed. */
export async function schoolTables(client) {
  const { rows } = await client.query(
    `select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'school_id' and table_name <> 'schools'
      order by table_name`,
  );
  return rows.map((r) => r.table_name);
}

/**
 * Delete every row belonging to `schoolId`, then the school itself.
 *
 * `passes` matters: several tables reference each other (invoices ->
 * payment_allocations, students -> student_enrollments). Replica mode has the
 * foreign keys off, so order does not have to be right — but a table that fails
 * for its own reason (a trigger, a column that is not nullable in a view) is
 * retried on the next pass, and the caller can see what still failed.
 *
 * Returns the names of tables that still held rows at the end, so a test can
 * assert its own fixture really went away instead of assuming it.
 */
export async function sweepSchool(client, schoolId, { passes = 6 } = {}) {
  const tables = await schoolTables(client);
  const failures = new Map();
  // A savepoint per statement is not optional. One DELETE that fails for its own
  // reason (a trigger, an append-only table) aborts the whole transaction in
  // PostgreSQL, and every statement after it then fails with "current
  // transaction is aborted" — which makes the sweep look like it cleaned three
  // hundred tables and actually cleaned none. MEASURED: the first version of
  // this function did exactly that and reported `-1` left for every table.
  const attempt = async (sql, arg) => {
    await client.query("savepoint sweep_step");
    try {
      await client.query(sql, arg);
      await client.query("release savepoint sweep_step");
      return null;
    } catch (e) {
      await client.query("rollback to savepoint sweep_step");
      return e.message.slice(0, 120);
    }
  };
  for (let pass = 0; pass < passes; pass++) {
    for (const t of tables) {
      const err = await attempt(`delete from public.${t} where school_id = $1`, [schoolId]);
      if (err) failures.set(t, err);
      else failures.delete(t);
    }
  }
  const schoolErr = await attempt(`delete from public.schools where id = $1`, [schoolId]);
  if (schoolErr) failures.set("schools", schoolErr);
  const left = [];
  for (const t of [...tables, "schools"]) {
    const key = t === "schools" ? "id" : "school_id";
    const r = await client.query(`select count(*)::int n from public.${t} where ${key} = $1`, [schoolId])
      .catch(() => ({ rows: [{ n: 0 }] }));
    if (r.rows[0]?.n) left.push(`${t}=${r.rows[0].n}`);
  }
  return { left, failures: [...failures.entries()] };
}

/** Remove rows whose school no longer exists — the residue of older, shorter sweeps. */
export async function sweepOrphans(client) {
  const tables = await schoolTables(client);
  let removed = 0;
  for (const t of tables) {
    await client.query("savepoint sweep_orphan");
    try {
      const r = await client.query(
        `delete from public.${t} x where not exists (select 1 from public.schools s where s.id = x.school_id)`,
      );
      removed += r.rowCount ?? 0;
      await client.query("release savepoint sweep_orphan");
    } catch {
      await client.query("rollback to savepoint sweep_orphan");
    }
  }
  return removed;
}
