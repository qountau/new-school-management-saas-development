import Link from "next/link";
import { redirect } from "next/navigation";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionForm, SubmitButton, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { marksSheet } from "@/dal/exams";
import { getT, requireSchool } from "@/lib/context";
import { formatDate } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { isUuid } from "@/dal/guard";
import { saveMarksAction } from "../actions";

export default async function MarksEntryPage({ searchParams }: { searchParams: Promise<{ exam?: string; subject?: string }> }) {
  const ctx = await requireSchool("results.enter_marks");
  const t = await getT();
  const sp = await searchParams;
  if (!isUuid(sp.exam) || !isUuid(sp.subject)) redirect("/exams");
  const data = await marksSheet(ctx, sp.exam, sp.subject);
  if (!data) redirect("/exams");
  const { exam, subject, students } = data;
  const editable = exam.status === "draft";

  return (
    <>
      <PageHeader title={t("exam.sheetFor", { e: exam.name, s: subject.name })}
        description={`${t(`exam.kind.${exam.kind}` as Key)} · ${formatDate(exam.held_on, ctx.settings.dateFormat, ctx.lang)} · ${t("exam.maxMarks")}: ${exam.max_marks}`}
        actions={<Link href={`/exams/${exam.id}`} className="btn btn-secondary">{t("common.back")}</Link>} />
      {students.length === 0 ? (
        <div className="panel"><EmptyState title={t("exam.noStudents")} description={t("exam.noStudentsHint")} /></div>
      ) : !editable ? (
        <Section title={t("exam.readOnlyTitle")} description={t("exam.readOnlyHint")} actions={<StatusBadge status={exam.status} t={t} />}>
          <ul className="divide-y divide-line/70">{students.filter((s) => s.marks !== null).map((s) => (
            <li key={s.student_id} className="flex items-center justify-between px-5 py-3">
              <span className="text-[13.5px] font-medium">{s.first_name} {s.last_name} <span className="num ml-1 text-[12px] font-normal text-muted">{s.admission_number}</span></span>
              <span className="num text-[14px] font-medium">{s.marks}</span>
            </li>
          ))}</ul>
        </Section>
      ) : (
        <ActionForm action={saveMarksAction} className="panel">
          <input type="hidden" name="exam_id" value={exam.id} />
          <input type="hidden" name="subject_id" value={subject.id} />
          <p className="border-b border-line px-5 py-3 text-[13px] text-muted">{t("exam.sheetHint", { m: exam.max_marks })}</p>
          <ul className="divide-y divide-line/70">
            {students.map((s) => (
              <li key={s.student_id} className="flex items-center justify-between gap-4 px-5 py-2.5">
                <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{s.first_name} {s.last_name} <span className="num ml-1 text-[12px] font-normal text-muted">{s.admission_number}</span></span>
                <div className="w-28 shrink-0">
                  <label className="sr-only" htmlFor={`marks_${s.student_id}`}>{s.first_name} {s.last_name}</label>
                  <input id={`marks_${s.student_id}`} name={`marks_${s.student_id}`} type="number" inputMode="decimal" min={0} max={exam.max_marks} step="0.5"
                    defaultValue={s.marks ?? ""} placeholder="—" className="input h-9 text-right num" />
                </div>
              </li>
            ))}
          </ul>
          <div className="sticky bottom-16 flex items-center justify-between gap-3 border-t border-line bg-surface/95 px-5 py-3 backdrop-blur lg:bottom-0">
            <p className="text-[13px] text-muted">{t("att.studentsCount", { n: students.length })}</p>
            <SubmitButton>{t("exam.saveMarks")}</SubmitButton>
          </div>
        </ActionForm>
      )}
    </>
  );
}

