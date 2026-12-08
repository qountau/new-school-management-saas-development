import Link from "next/link";
import { notFound } from "next/navigation";
import { PrintButton } from "@/components/ui/PrintButton";
import { EmptyState } from "@/components/ui/Blocks";
import { loadReportCard } from "@/dal/report-cards";
import { getT, requireSchool } from "@/lib/context";
import type { T } from "@/lib/i18n";
import { formatDate, formatNumber, formatPhone } from "@/lib/format";

/**
 * The report card (FI-02, Section 7).
 *
 * A server component that reads one card through the DAL, so the permission decision is made once,
 * by `report_card()` / `report_card_for_teacher()`, before any mark reaches the markup. There is no
 * client-side fetch and nothing to bypass: a parent who edits the id in the URL gets a 404 or a 403
 * from this page, because the RPC refuses before the page can render.
 *
 * Printing: the shell's sidebar and top bar are marked `no-print` (see app-shell), and the card
 * itself is a `print-area`, so `window.print()` produces the document and nothing else. The print
 * button is an existing client component used by the fee receipt.
 */
export default async function ReportCardPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ term?: string }>;
}) {
  const ctx = await requireSchool();
  const t = await getT();
  const { id } = await params;
  const { term } = await searchParams;

  const result = await loadReportCard(ctx, id, term || undefined);

  // "Not found" and "not yours" are answered differently on purpose. A pupil outside the caller's
  // school is a 404, so a probe cannot use this page to learn which ids exist. A pupil in the
  // caller's own school whom they have no claim on is a 403 page that says so.
  if (!result.ok && result.reason === "NOT_FOUND") notFound();
  if (!result.ok) return <Forbidden t={t} />;

  const { report, school, period } = result.sheet;

  /**
   * MEASURED: `report.student` can be null even when the card renders. The SQL builds it
   * from the pupil's enrolment in the card's year, and a pupil whose enrolment sits in a
   * different year — a fresh admission before the year is switched, or a card opened for a
   * past term — produces an empty node. Reading `student.name` then threw, and Next served
   * a 200 page carrying a client error digest rather than the card. The card's identity is
   * the pupil's, so we fall back to the record the page already has; the period is shown
   * beside it, which is where the year belongs anyway.
   */
  const { subjects, overall } = report;
  // The SQL now builds this node from the pupil row, so it is present whenever a card is
  // returned; the fallback exists only so a missing node prints a dash rather than taking
  // the page down.
  const student = report.student ?? { id, name: "—", admission_number: "—", class_name: null };
  /**
   * The Grade column is printed only when the school has a scale.
   *
   * A school that has not set one yet would otherwise get an empty "Grade" heading on
   * every card, which reads as a fault rather than a setting — and the SQL already
   * returns null for every grade in that case, so the column would carry no
   * information. When a scale exists but a particular mark falls outside it, the cell
   * shows an em dash: that is a real gap in the school's scale and the person who
   * printed the card should see it.
   */
  const hasScale = report.grade_scale?.configured === true;
  const df = ctx.settings.dateFormat;
  const n = (v: number) => formatNumber(v, ctx.lang);

  return (
    <>
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <Link href={`/students/${id}`} className="btn btn-ghost">← {t("rc.backToStudent")}</Link>
        <div className="flex gap-2">
          {canPrint(subjects.length) && <PrintButton label={t("rc.print")} />}
        </div>
      </div>

      <article className="panel print-area mx-auto max-w-3xl p-8 sm:p-10" aria-label={t("rc.title")}>
        <header className="flex flex-wrap items-start justify-between gap-6 border-b border-line pb-6">
          <div>
            <h1 className="text-[20px]">{school.name}</h1>
            <p className="mt-1 text-[13px] text-muted">{[school.address, school.region].filter(Boolean).join(", ")}</p>
            <p className="text-[13px] text-muted">{[formatPhone(school.phone), school.email].filter((x) => x && x !== "—").join(" · ")}</p>
          </div>
          <div className="text-right">
            <p className="text-[12px] font-medium uppercase tracking-[0.08em] text-muted">{t("rc.title")}</p>
            <p className="mt-1 text-[14px] font-medium">{report.period?.year ?? period.year}</p>
            {(report.period?.term ?? period.term) && <p className="text-[13px] text-muted">{report.period?.term ?? period.term}</p>}
          </div>
        </header>

        <dl className="mt-6 grid gap-x-8 gap-y-4 text-[13.5px] sm:grid-cols-3">
          <div>
            <dt className="text-muted">{t("rc.pupil")}</dt>
            <dd className="mt-0.5 font-medium">{student.name}</dd>
          </div>
          <div>
            <dt className="text-muted">{t("rc.admission")}</dt>
            <dd className="num mt-0.5 font-medium">{student.admission_number}</dd>
          </div>
          <div>
            <dt className="text-muted">{t("rc.class")}</dt>
            <dd className="mt-0.5 font-medium">{student.class_name ?? t("common.notEnrolled")}</dd>
          </div>
        </dl>

        {subjects.length === 0 ? (
          <div className="mt-6">
            <EmptyState title={t("rc.noMarks")} description={t("rc.noMarksHint")} />
          </div>
        ) : (
          <>
            <div className="mt-6 overflow-x-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>{t("rc.subject")}</th>
                    <th className="right">{t("rc.marksObtained")}</th>
                    <th className="right">{t("rc.percent")}</th>
                    {hasScale && <th className="right">{t("rc.grade")}</th>}
                    <th className="right">{t("rc.position")}</th>
                  </tr>
                </thead>
                <tbody>
                  {subjects.map((s) => (
                    <tr key={s.subject}>
                      <td className="font-medium">{s.subject}</td>
                      <td className="right num">
                        {n(s.marks)} <span className="text-muted">{t("rc.outOf")} {n(s.max_marks)}</span>
                      </td>
                      <td className="right num">{s.percentage}%</td>
                      {hasScale && <td className="right num font-medium">{s.grade ?? "—"}</td>}
                      <td className="right num">
                        {s.position_in_subject && s.cohort_size ? `${s.position_in_subject}/${s.cohort_size}` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {overall && (
                  <tfoot>
                    <tr>
                      <th>{t("rc.overall")}</th>
                      <th className="right num">{n(overall.total_marks)} <span className="text-muted">{t("rc.outOf")} {n(overall.max_marks)}</span></th>
                      <th className="right num">{overall.percentage}%</th>
                      {hasScale && <th className="right num">{overall.grade ?? "—"}</th>}
                      <th className="right num">{overall.rank && overall.cohort_size ? `${overall.rank}/${overall.cohort_size}` : "—"}</th>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>

            {overall && (
              <div className="mt-6 grid gap-4 sm:grid-cols-3">
                <Figure label={t("rc.total")} value={`${n(overall.total_marks)} / ${n(overall.max_marks)}`} />
                <Figure label={t("rc.percentage")} value={`${overall.percentage}%`} />
                <Figure
                  label={t("rc.rank")}
                  value={overall.rank && overall.cohort_size ? `${overall.rank} ${t("rc.of")} ${overall.cohort_size}` : "—"}
                />
              </div>
            )}

            {/* Position is only meaningful against its cohort, so the size is stated and the tie
                rule (S6-13: ties share a place) is spelled out rather than assumed. */}
            <p className="mt-4 text-[12.5px] text-muted">
              {overall?.cohort_size ? t("rc.cohort", { n: overall.cohort_size }) : t("rc.noCohort")}
            </p>
          </>
        )}

        {/* The teacher's remark for this period, or an explicit statement that none was
            written. Never an empty box: a blank area on a printed card reads as a fault. */}
        <div className="mt-8 border-t border-line pt-6">
          <p className="text-[12.5px] font-medium uppercase tracking-[0.08em] text-muted">{t("rc.remark")}</p>
          {report.remark?.text ? (
            <>
              <p className="mt-2 whitespace-pre-line text-[13.5px] leading-relaxed">{report.remark.text}</p>
              {report.remark.author && (
                <p className="mt-2 text-[12.5px] text-muted">— {report.remark.author}</p>
              )}
            </>
          ) : (
            <p className="mt-2 text-[13.5px] text-muted">{t("rc.noRemark")}</p>
          )}
        </div>

        <footer className="mt-8 flex flex-wrap justify-between gap-2 border-t border-line pt-4 text-[12px] text-muted">
          <span>{t("rc.issued")}: <span className="num">{formatDate(new Date(), df, ctx.lang, ctx.settings.timezone)}</span></span>
          <span className="num">{student.admission_number}</span>
        </footer>
      </article>
    </>
  );
}

/** Nothing to print on an empty card; the button would produce a blank sheet. */
function canPrint(subjectCount: number) {
  return subjectCount > 0;
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line px-4 py-3">
      <p className="text-[12.5px] text-muted">{label}</p>
      <p className="num mt-1 text-[18px] font-medium">{value}</p>
    </div>
  );
}

function Forbidden({ t }: { t: T }) {
  return (
    <div className="panel mx-auto max-w-xl p-8 text-center">
      <h1 className="text-[18px]">{t("rc.forbidden")}</h1>
      <p className="mt-2 text-[13.5px] text-muted">{t("rc.forbiddenHint")}</p>
    </div>
  );
}
