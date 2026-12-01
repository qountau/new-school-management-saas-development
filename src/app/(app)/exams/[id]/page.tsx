import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { examsOverview } from "@/dal/exams";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatNumber, formatPercent } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { isUuid } from "@/dal/guard";
import { one, rows, withUser } from "@/lib/db";
import { setExamStatusAction } from "../actions";

const NEXT_STEP: Record<string, { to: string; perm: string }> = {
  draft: { to: "pending", perm: "results.enter_marks" },
  pending: { to: "approved", perm: "results.approve" },
  approved: { to: "published", perm: "results.approve" },
};

export default async function ExamDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSchool(["results.view", "results.enter_marks"]);
  const t = await getT();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const data = await withUser(ctx.userId, async (db) => {
    const exam = await one<{ id: string; name: string; kind: string; held_on: string; max_marks: string; status: string; term_name: string | null }>(db,
      `select e.id, e.name, e.kind, e.held_on, e.max_marks::text, e.status, tm.name as term_name
       from public.exams e left join public.terms tm on tm.school_id = e.school_id and tm.id = e.term_id
       where e.school_id = $1 and e.id = $2`, [ctx.schoolId, id]);
    if (!exam) return null;
    // Per-subject summary: entered count, average, best, worst
    const subjects = await rows<{ subject_id: string; subject: string; entered: number; avg: string | null; high: string | null; low: string | null }>(db,
      `select sub.id as subject_id, sub.name as subject, count(r.id)::int as entered,
              round(avg(r.marks), 1)::text as avg, max(r.marks)::text as high, min(r.marks)::text as low
       from public.subjects sub
       left join public.exam_results r on r.school_id = sub.school_id and r.subject_id = sub.id and r.exam_id = $2 and r.is_current
       where sub.school_id = $1 and exists (
         select 1 from public.class_subjects cs
         join public.student_enrollments e on e.school_id = cs.school_id and e.class_id = cs.class_id and e.status = 'enrolled'
         join public.academic_years y on y.school_id = e.school_id and y.id = e.academic_year_id and y.is_current
         where cs.school_id = sub.school_id and cs.subject_id = sub.id)
       group by sub.id order by lower(sub.name)`, [ctx.schoolId, id]);
    return { exam, subjects };
  });
  if (!data) notFound();
  const { exam, subjects } = data;
  const enter = can(ctx, "results.enter_marks");
  const next = NEXT_STEP[exam.status];
  const df = ctx.settings.dateFormat;

  return (
    <>
      <PageHeader title={exam.name}
        description={`${t(`exam.kind.${exam.kind}` as Key)} · ${formatDate(exam.held_on, df, ctx.lang)}${exam.term_name ? ` · ${exam.term_name}` : ""} · ${t("exam.maxMarks")}: ${exam.max_marks}`}
        actions={<>
          <StatusBadge status={exam.status} t={t} />
          {enter && exam.status === "draft" && <Link href={`/exams/entry?exam=${exam.id}`} className="btn btn-primary btn-sm">{t("exam.enterMarks")}</Link>}
          {next && can(ctx, next.perm) && (
            <ActionDialog action={setExamStatusAction} title={t("exam.advanceTitle")} description={t("exam.advanceHint")} trigger={t(`exam.to.${next.to}` as Key)} submitLabel={t("common.save")} triggerClassName="btn btn-secondary btn-sm">
              <input type="hidden" name="exam_id" value={exam.id} />
              <input type="hidden" name="status" value={next.to} />
              <p className="text-[13.5px] text-muted">{t(`exam.to.${next.to}` as Key)}</p>
            </ActionDialog>
          )}
        </>} />
      {subjects.length === 0 ? (
        <div className="panel"><EmptyState title={t("exam.noSubjects")} description={t("exam.noSubjectsHint")} /></div>
      ) : (
        <Section title={t("exam.subjectSummary")} description={t("exam.subjectSummaryHint")}>
          <div className="overflow-x-auto"><table className="data-table stack">
            <thead><tr>
              <th>{t("acad.subject")}</th><th className="right">{t("exam.entered")}</th>
              <th className="right">{t("exam.average")}</th><th className="right">{t("exam.high")}</th><th className="right">{t("exam.low")}</th>
              {enter && exam.status === "draft" && <th className="right"><span className="sr-only">{t("common.actions")}</span></th>}
            </tr></thead>
            <tbody>{subjects.map((s) => (
              <tr key={s.subject_id}>
                <td data-label={t("acad.subject")} className="font-medium">{s.subject}</td>
                <td data-label={t("exam.entered")} className="right num">{s.entered}</td>
                <td data-label={t("exam.average")} className="right num">{s.avg ? formatNumber(Number(s.avg), ctx.lang) : "—"}</td>
                <td data-label={t("exam.high")} className="right num">{s.high ?? "—"}</td>
                <td data-label={t("exam.low")} className="right num">{s.low ?? "—"}</td>
                {enter && exam.status === "draft" && (
                  <td data-label="" className="right">
                    <Link href={`/exams/entry?exam=${exam.id}&subject=${s.subject_id}`} className="btn btn-ghost btn-sm">{t("exam.enterMarks")}</Link>
                  </td>
                )}
              </tr>
            ))}</tbody>
          </table></div>
        </Section>
      )}
    </>
  );
}
