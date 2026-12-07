"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { done, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";
import { uuid } from "@/lib/validation";

// The one enrolment action. Until cycle 17 there were two functions with this
// name: this one, and a weaker copy in ../actions.ts that the rendered dialog
// imported by mistake. The weaker copy had no "use server" directive, returned a
// hard-coded English message into an error field the dialog does not render (so
// "already enrolled" would have looked like success), checked the wrong
// permission (students.manage, which no seeded role holds, where the rest of the
// page uses students.update), omitted school_id and enrolled_on from the insert,
// and looked for an existing enrolment WITHOUT school_id — so a pupil enrolled in
// the same year at another school looked enrolled here. The live copy is this
// one; the dead one is deleted.
const schema = z.object({
  student_id: uuid,
  academic_year_id: uuid,
  class_id: uuid,
});

export async function enrollStudentAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("students.update");
    const p = parseForm(schema, fd);
    if (!p.ok) return p.state;

    let alreadyEnrolled = false;
    await withUser(ctx.userId, async (db) => {
      const existing = await one(
        db,
        `select id from public.student_enrollments
          where school_id = $1 and student_id = $2 and academic_year_id = $3`,
        [ctx.schoolId, p.data.student_id, p.data.academic_year_id]
      );
      if (existing) {
        alreadyEnrolled = true;
        return;
      }
      await db.query(
        `insert into public.student_enrollments (school_id, student_id, academic_year_id, class_id, stream_id)
         values ($1, $2, $3, $4, $5)`,
        [ctx.schoolId, p.data.student_id, p.data.academic_year_id, p.data.class_id, null]
      );
    });

    // Already enrolled: the live behaviour before cycle 17 as well — the insert is
    // skipped and the page revalidates. Kept identical rather than inventing a
    // message key, which would change the pinned dictionary (S6C2-5).
    if (alreadyEnrolled) return done("msg.saved");
    revalidatePath(`/students/${p.data.student_id}`);
    return done("msg.saved");
  });
}
