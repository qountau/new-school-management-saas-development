import { revalidatePath } from "next/cache";
import { requireSchool } from "@/lib/context";
import { one, withUser } from "@/lib/db";

export async function enrollStudentAction(prevState: any, formData: FormData) {
  const ctx = await requireSchool("students.manage");

  const studentId = formData.get("student_id") as string;
  const classId = formData.get("class_id") as string;
  const academicYearId = formData.get("academic_year_id") as string;

  if (!studentId || !classId || !academicYearId) {
    return { ok: false, message: "Please select both an academic year and a class." };
  }

  try {
    await withUser(ctx.userId, async (db) => {
      // App-level check: a student may hold only ONE class per academic year,
      // so we look for ANY existing enrollment in that year (any class).
      const existing = await one(
        db,
        `select class_id from public.student_enrollments
         where student_id = $1 and academic_year_id = $2`,
        [studentId, academicYearId]
      );

      if (existing) {
        throw new Error(
          "This student already has a class for this academic year. Unenroll from it first if you want to change classes."
        );
      }

      await db.query(
        `insert into public.student_enrollments
           (student_id, class_id, academic_year_id, status, enrolled_on)
         values ($1, $2, $3, 'enrolled', CURRENT_DATE)`,
        [studentId, classId, academicYearId]
      );
    });

    revalidatePath(`/students/${studentId}`);
    return { ok: true, message: "Enrolled successfully!" };
  } catch (err: any) {
    // Two concurrent requests can both pass the app check and race to insert.
    // The DB constraint catches that race — translate it into a clean message.
    // The constraint-name test covers wrappers that drop the pg error code.
    if (
      err?.code === "23505" ||
      err?.message?.includes("student_enrollments_student_year_uq")
    ) {
      return {
        ok: false,
        message: "This student already has a class for this academic year.",
      };
    }
    return { ok: false, message: err.message || "Failed to enroll student." };
  }
}