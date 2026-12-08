import Link from "next/link";
import { notFound } from "next/navigation";
import { FileText, UserPlus, Pencil, ScrollText } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { Avatar, EmptyState, Metric, Section, Tabs } from "@/components/ui/Blocks";
import { getStudent, studentAttendance, studentDocuments, studentGuardians, studentHistory, STUDENT_STATUSES } from "@/dal/students";
import { studentResults } from "@/dal/exams";
import { canOpenReportCard } from "@/dal/report-cards";
import { canWriteRemark, currentReportPeriod, reportRemark } from "@/dal/grading";
import { RemarkCard } from "./remark-card";
import { saveTeacherRemarkAction } from "@/app/(app)/settings/academics/grading/actions";
import { filesForStudent } from "@/dal/files";
import { studentFinance } from "@/dal/finance";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatDateTime, formatMoney, formatNumber, formatPercent, formatPhone, fullName } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { correctAttendanceAction } from "../../attendance/actions";
import { addGuardianAction, changeStatusAction, editGuardianAction, revokeGuardianAccessAction } from "../actions";
import { rows, withUser } from "@/lib/db";
import { EnrollDialog } from "@/components/students/enroll-dialog";
import { GenerateInviteButton } from "@/components/students/generate-invite-button";

const TABS = ["overview", "attendance", "results", "fees", "guardians", "documents", "history"] as const;
type Tab = (typeof TABS)[number];

export default async function StudentProfile({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  // TEMPORARY diagnostic (removed once the CI-only truncation is located): each marker that
  // reaches the server log tells us the last step this page completed.
  console.log("[students/[id]] ENTER");
  const ctx = await requireSchool();
  const t = await getT();
  const { id } = await params;
  const trace = (step: string) => console.log(`[students/[id]] ${step} (${id})`);
  const student = (await getStudent(ctx, id)) ?? notFound();

  const [years, classes] = await withUser(ctx.userId, async (db) => {
    const yrs = await rows<{ id: string; name: string }>(db, "select id, name from public.academic_years where school_id = $1 order by name desc", [ctx.schoolId]);
    const cls = await rows<{ id: string; name: string }>(db, "select id, name from public.classes where school_id = $1 order by name asc", [ctx.schoolId]);
    return [yrs, cls];
  });

  const isFamily = ctx.roles.includes("parent") || ctx.roles.includes("student");
  const allowed: Record<Tab, boolean> = {
    overview: true,
    attendance: can(ctx, "attendance.view") || isFamily,
    results: can(ctx, "results.view") || isFamily,
    fees: can(ctx, "finance.view") || ctx.roles.includes("parent"),
    // `studentGuardians` requires guardians.manage. Offering the tab to anyone with
    // students.view put a working tab in front of a caller the DAL then refuses.
    guardians: can(ctx, "guardians.manage"),
    documents: can(ctx, "documents.view"),
    history: can(ctx, "students.view"),
  };
  // FI-02: shown only when the caller can actually open this pupil's card — a school-wide results
  // remit, the pupil's own family, or a teacher assigned to the pupil's class.
  const canViewReportCard = await canOpenReportCard(ctx, id, isFamily);

  /**
   * The remark card (V2). It is offered only to a caller who can actually write one for
   * THIS pupil, and it always writes against the current term: a remark belongs to a
   * period, so there is no "unspecified" remark to save. A caller who may read but not
   * write still sees the remark, because it is part of the pupil's record.
   */
  // MEASURED (CI browser acceptance): with the remark lookups inline, the pupil profile streamed
  // its shell and then stopped — no pupil header, no tabs, no report-card button, and no error
  // boundary either, because the failure happens on the server during render. A remark is an
  // ancillary part of this page; it must never be able to remove the pupil's own record from it.
  // If the lookup fails, the remark card is not offered and the failure is logged with its stack,
  // which is also the only place a server-side cause can be seen from a browser test.
  let canWriteRemarkForPupil = false;
  let remarkPeriod: Awaited<ReturnType<typeof currentReportPeriod>> = null;
  let existingRemark: Awaited<ReturnType<typeof reportRemark>> = null;
  try {
    const [writable, period] = await Promise.all([canWriteRemark(ctx, id), currentReportPeriod(ctx)]);
    canWriteRemarkForPupil = writable;
    remarkPeriod = period;
    existingRemark = period ? await reportRemark(ctx, id, period.yearId, period.termId) : null;
  } catch (error) {
    console.error(`[students/[id]] remark lookup failed for ${id}`, error);
  }
  const showRemark = canWriteRemarkForPupil || (existingRemark !== null && can(ctx, "results.manage_remarks"));
  trace(`remark block done show=${showRemark} period=${remarkPeriod ? "yes" : "no"}`);
  const sp = await searchParams;
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") && allowed[sp.tab as Tab] ? (sp.tab as Tab) : "overview";
  const name = fullName(student);
  const df = ctx.settings.dateFormat;
  const money = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);

  trace(`pre-render tab=${tab} perms=${[...ctx.perms].filter((p) => p.startsWith("students.") || p.startsWith("guardians.") || p.startsWith("results.")).sort().join(",")} roles=${ctx.roles.join(",")}`);
  const base = `/students/${id}`;
  const tabs = TABS.filter((x) => allowed[x]).map((x) => ({ id: x, href: x === "overview" ? base : `${base}?tab=${x}`, label: t(`stu.tab.${x}` as Key) }));

  return (
    <>
      <header className="panel mb-6 flex flex-col gap-5 p-5 sm:flex-row sm:items-center">
        <Avatar name={name} size={64} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5"><h1 className="text-[24px]">{name}</h1><StatusBadge status={student.status} t={t} /></div>
          <p className="mt-1 text-[14px] text-muted">
            <span className="num">{student.admission_number}</span> · {student.class_name ? `${student.class_name}${student.stream_name ? ` ${student.stream_name}` : ""}` : t("common.notEnrolled")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canViewReportCard && (
            <Link href={`/students/${id}/report-card`} className="btn btn-secondary no-print">
              <ScrollText className="size-4" aria-hidden /> {t("rc.view")}
            </Link>
          )}
          {can(ctx, "students.update") && !student.class_id && <EnrollDialog studentId={id} years={years} classes={classes} />}
          {can(ctx, "finance.record_payment") && <Link href={`/finance/payments/new?student=${id}`} className="btn btn-primary">{t("dash.recordPayment")}</Link>}
          {can(ctx, "students.archive") && (
            <ActionDialog action={changeStatusAction} title={t("stu.changeStatus")} description={t("stu.changeStatusHint")} trigger={t("stu.changeStatus")} submitLabel={t("common.save")}>
              <input type="hidden" name="student_id" value={id} />
              <SelectField name="status" label={t("common.status")} required defaultValue={student.status} options={STUDENT_STATUSES.map((s) => ({ value: s, label: t(`status.${s}` as Key) }))} />
            </ActionDialog>
          )}
        </div>
      </header>
      <Tabs items={tabs} current={tab} />

      {tab === "overview" && <Overview />}
      {tab === "attendance" && <AttendanceTab />}
      {tab === "results" && <ResultsTab />}
      {tab === "fees" && <FeesTab />}
      {tab === "guardians" && <GuardiansTab />}
      {tab === "documents" && <DocumentsTab />}
      {tab === "history" && <HistoryTab />}
    </>
  );

  async function Overview() {
    const att = allowed.attendance ? await studentAttendance(ctx, id) : null;
    const fin = allowed.fees ? await studentFinance(ctx, id) : null;
    // Ask the SAME question the DAL asks. `studentGuardians` enforces `guardians.manage`, not
    // `students.view`, and it DENIES by throwing — so the old guard let a teacher (who may view
    // the pupil but not their guardians' contact details) through, and the whole page became the
    // crash boundary. MEASURED: teacher permissions include students.view but not
    // guardians.manage; every pupil profile rendered "Something went wrong" for a teacher.
    const guardians = can(ctx, "guardians.manage") ? await studentGuardians(ctx, id) : [];
    const total = att?.summary.reduce((s, r) => s + r.n, 0) ?? 0;
    const attended = att?.summary.filter((r) => r.status === "present" || r.status === "late").reduce((s, r) => s + r.n, 0) ?? 0;
    const outstanding = fin?.invoices.filter((i) => i.payment_status !== "void").reduce((s, i) => s + Number(i.balance), 0) ?? 0;
    const primary = guardians.find((g) => g.is_primary) ?? guardians[0];
    return (
      <div className="grid gap-6 lg:grid-cols-3">
        <Section title={t("stu.personal")} className="lg:col-span-2">
          <dl className="grid gap-x-8 gap-y-4 p-5 sm:grid-cols-2">
            {([
              ["stu.gender", student.gender === "female" ? t("stu.female") : t("stu.male")],
              ["stu.dob", formatDate(student.date_of_birth, df, ctx.lang)],
              ["stu.admittedOn", formatDate(student.admitted_on, df, ctx.lang)],
              ["stu.nationality", student.nationality ?? "—"],
              ["stu.address", student.address ?? "—"],
              ["stu.previousSchool", student.previous_school ?? "—"],
            ] as [Key, string][]).map(([k, v]) => (
              <div key={k}><dt className="text-[12.5px] text-muted">{t(k)}</dt><dd className="mt-0.5 text-[14px]">{v}</dd></div>
            ))}
          </dl>
        </Section>
        <div className="space-y-4">
          {att && <Metric label={t("stu.attendance90")} value={total ? formatPercent(attended, total) : "—"} sub={total ? t("dash.attendanceOf", { a: formatNumber(attended, ctx.lang), b: formatNumber(total, ctx.lang) }) : t("stu.noAttendance")} />}
          {fin && <Metric label={t("fin.balance")} value={money(String(outstanding))} tone={fin.invoices.some((i) => i.payment_status === "overdue") ? "danger" : "default"} sub={fin.invoices.some((i) => i.payment_status === "overdue") ? t("status.overdue") : undefined} />}
          {primary && <div className="panel px-5 py-4"><p className="text-[12.5px] font-medium text-muted">{t("stu.primaryGuardian")}</p><p className="mt-1 font-medium">{primary.full_name}</p><p className="num text-[13px] text-muted">{formatPhone(primary.phone)}</p></div>}
        </div>
        {showRemark && (
          <div className="lg:col-span-3">
            {remarkPeriod ? (
              <RemarkCard
                action={saveTeacherRemarkAction}
                studentId={id}
                academicYearId={remarkPeriod.yearId}
                termId={remarkPeriod.termId}
                yearName={remarkPeriod.yearName}
                termName={remarkPeriod.termName}
                initial={existingRemark?.text ?? ""}
                author={existingRemark?.author ?? null}
                canWrite={canWriteRemarkForPupil}
              />
            ) : (
              <div className="panel p-5">
                <h2 className="text-[15px] font-medium">{t("rm.title")}</h2>
                <p className="mt-2 text-[13px] text-muted"><strong>{t("rm.noPeriod")}</strong> — {t("rm.noPeriodHint")}</p>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  async function ResultsTab() {
    const { exams } = await studentResults(ctx, id);
    return (
      <Section title={t("stu.tab.results")} description={t("stu.resultsPublishedOnly")}>
        {exams.length === 0 ? <EmptyState title={t("stu.noResults")} description={t("stu.noResultsHint")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack"><thead><tr>
            <th>{t("exam.title")}</th><th>{t("acad.subject")}</th><th className="right">{t("exam.marks")}</th><th className="right">{t("exam.rank")}</th>
          </tr></thead>
            <tbody>{exams.map((e) => (
              <tr key={`${e.id}-${e.subject ?? ""}`}>
                <td data-label={t("exam.title")}><span className="font-medium">{e.name}</span> <span className="text-[12px] text-muted">{t(`exam.kind.${e.kind}` as Key)}</span></td>
                <td data-label={t("acad.subject")}>{e.subject ?? "—"}</td>
                <td data-label={t("exam.marks")} className="right num">{e.marks ?? "—"}</td>
                <td data-label={t("exam.rank")} className="right num">{e.rank && e.cohort ? `${e.rank}/${e.cohort}` : "—"}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
    );
  }

  async function AttendanceTab() {
    const { summary, recent } = await studentAttendance(ctx, id);
    const count = (s: string) => summary.find((r) => r.status === s)?.n ?? 0;
    return (
      <Section title={t("stu.tab.attendance")} description={t("stu.last90")}>
        <div className="grid grid-cols-2 gap-px border-b border-line bg-line/70 sm:grid-cols-4">
          {(["present", "late", "absent", "excused"] as const).map((s) => (
            <div key={s} className="bg-surface px-5 py-4"><StatusBadge status={s} t={t} /><p className="num mt-2 text-[22px] font-medium">{count(s)}</p></div>
          ))}
        </div>
        {recent.length === 0 ? <EmptyState title={t("stu.noAttendance")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.date")}</th><th>{t("common.status")}</th><th>{t("common.note")}</th><th className="right"><span className="sr-only">{t("common.actions")}</span></th></tr></thead>
            <tbody>{recent.map((r) => (
              <tr key={r.id}>
                <td data-label={t("common.date")} className="num text-[13px]">{formatDate(r.attendance_date, df, ctx.lang)}</td>
                <td data-label={t("common.status")}><span className="inline-flex items-center gap-2"><StatusBadge status={r.status} t={t} />{r.corrected && <span className="text-[12px] text-muted">{t("att.corrected")}</span>}</span></td>
                <td data-label={t("common.note")} className="text-muted">{r.note ?? "—"}</td>
                <td data-label="" className="right">
                  {can(ctx, "attendance.correct") && (
                    <ActionDialog action={correctAttendanceAction} title={t("att.correct")} description={t("att.correctHint")} trigger={t("att.correct")} submitLabel={t("common.save")} triggerClassName="btn btn-ghost btn-sm">
                      <input type="hidden" name="record_id" value={r.id} /><input type="hidden" name="student_id" value={id} />
                      <SelectField name="status" label={t("att.newStatus")} required options={(["present", "late", "absent", "excused"] as const).filter((s) => s !== r.status).map((s) => ({ value: s, label: t(`status.${s}` as Key) }))} />
                      <TextAreaField name="reason" label={t("att.reason")} required maxLength={300} hint={t("att.reasonHint")} />
                    </ActionDialog>
                  )}
                </td>
              </tr>))}
            </tbody></table></div>
        )}
      </Section>
    );
  }

  async function FeesTab() {
    const { invoices, payments } = await studentFinance(ctx, id);
    const out = invoices.filter((i) => i.payment_status !== "void").reduce((s, i) => s + Number(i.balance), 0);
    const paid = invoices.filter((i) => i.payment_status !== "void").reduce((s, i) => s + Number(i.paid_amount), 0);
    const due = invoices.filter((i) => i.payment_status !== "void").reduce((s, i) => s + Number(i.amount_due), 0);
    return (
      <div className="space-y-6">
        <div className="stagger grid gap-4 sm:grid-cols-3">
          <Metric index={0} label={t("fin.invoiced")} value={money(String(due))} />
          <Metric index={1} label={t("fin.collected")} value={money(String(paid))} />
          <Metric index={2} label={t("fin.balance")} value={money(String(out))} tone={out > 0 ? "danger" : "success"} />
        </div>
        <Section title={t("nav.invoices")}>
          {invoices.length === 0 ? <EmptyState title={t("fin.noInvoices")} /> : (
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("fin.invoiceNo")}</th><th>{t("fin.dueOn")}</th><th className="right">{t("fin.amountDue")}</th><th className="right">{t("fin.paid")}</th><th className="right">{t("fin.balance")}</th><th>{t("common.status")}</th></tr></thead>
              <tbody>{invoices.map((i) => (
                <tr key={i.invoice_id}>
                  <td data-label={t("fin.invoiceNo")} className="num text-[13px]">{can(ctx, "finance.view") ? <Link className="font-medium hover:text-brand" href={`/finance/invoices/${i.invoice_id}`}>{i.invoice_number}</Link> : i.invoice_number}</td>
                  <td data-label={t("fin.dueOn")} className="num text-[13px]">{formatDate(i.due_on, df, ctx.lang)}</td>
                  <td data-label={t("fin.amountDue")} className="right num">{money(i.amount_due)}</td>
                  <td data-label={t("fin.paid")} className="right num">{money(i.paid_amount)}</td>
                  <td data-label={t("fin.balance")} className="right num font-medium">{money(i.balance)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={i.payment_status} t={t} /></td>
                </tr>))}
              </tbody></table></div>
          )}
        </Section>
        <Section title={t("nav.payments")}>
          {payments.length === 0 ? <EmptyState title={t("dash.noPayments")} /> : (
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("fin.receiptNo")}</th><th>{t("common.date")}</th><th>{t("fin.method")}</th><th className="right">{t("fin.amount")}</th><th>{t("common.status")}</th></tr></thead>
              <tbody>{payments.map((p) => (
                <tr key={p.id}>
                  <td data-label={t("fin.receiptNo")} className="num text-[13px]"><Link className="font-medium hover:text-brand" href={`/finance/payments/${p.id}`}>{p.receipt_number}</Link></td>
                  <td data-label={t("common.date")} className="num text-[13px]">{formatDate(p.received_on, df, ctx.lang)}</td>
                  <td data-label={t("fin.method")}>{t(`method.${p.method}` as Key)}</td>
                  <td data-label={t("fin.amount")} className="right num">{money(p.amount)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={p.status} t={t} /></td>
                </tr>))}
              </tbody></table></div>
          )}
        </Section>
      </div>
    );
  }

  async function GuardiansTab() {
    const guardians = await studentGuardians(ctx, id);
    return (
      <Section title={t("stu.tab.guardians")} actions={can(ctx, "guardians.manage") && (
        <ActionDialog action={addGuardianAction} title={t("stu.addGuardian")} trigger={<><UserPlus className="size-4" aria-hidden />{t("stu.addGuardian")}</>} submitLabel={t("common.save")} triggerClassName="btn btn-secondary btn-sm">
          <input type="hidden" name="student_id" value={id} />
          <TextField name="full_name" label={t("stu.guardianName")} required />
          <SelectField name="relationship" label={t("stu.relationship")} required defaultValue="guardian" options={["mother", "father", "guardian", "grandparent", "sibling", "other"].map((r) => ({ value: r, label: t(`rel.${r}` as Key) }))} />
          <TextField name="phone" type="tel" label={t("stu.guardianPhone")} hint={t("common.phoneHint")} />
          <TextField name="email" type="email" label={t("stu.guardianEmail")} />
        </ActionDialog>)}>
        {guardians.length === 0 ? <EmptyState title={t("stu.noGuardians")} description={t("stu.noGuardiansHint")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.name")}</th><th>{t("stu.relationship")}</th><th>{t("common.phone")}</th><th>{t("common.email")}</th><th>{t("stu.portal")}</th><th className="right"><span className="sr-only">{t("common.actions")}</span></th></tr></thead>
            <tbody>{guardians.map((g) => (
              <tr key={g.id}>
                <td data-label={t("common.name")} className="font-medium">{g.full_name} {g.is_primary && <span className="badge badge-info ml-1">{t("stu.primary")}</span>}</td>
                <td data-label={t("stu.relationship")}>{t(`rel.${g.relationship}` as Key)}</td>
                <td data-label={t("common.phone")} className="num text-[13px]">{formatPhone(g.phone)}</td>
                <td data-label={t("common.email")}>{g.email ?? "—"}</td>
                <td data-label={t("stu.portal")}>
                  {g.portal ? (
                    <div className="flex items-center gap-2">
                      {g.active ? (
                        <span className="badge badge-success">{t("stu.portalLinked")}</span>
                      ) : (
                        <span className="badge badge-warning" title="Parent can sign in but cannot see this child">Access revoked</span>
                      )}
                      {can(ctx, "guardians.manage") && (
                        <ActionDialog action={revokeGuardianAccessAction}
                          title={g.active ? "Revoke portal access" : "Restore portal access"}
                          description={g.active
                            ? "The parent immediately loses visibility of this child (records, fees, attendance). You can restore access at any time."
                            : "The parent regains visibility of this child."}
                          trigger={g.active ? "Revoke" : "Restore"}
                          submitLabel={g.active ? "Revoke" : "Restore"}
                          triggerClassName="btn btn-ghost btn-sm">
                          <input type="hidden" name="student_id" value={id} />
                          <input type="hidden" name="guardian_id" value={g.id} />
                          <input type="hidden" name="active" value={g.active ? "false" : "true"} />
                        </ActionDialog>
                      )}
                    </div>
                  ) : can(ctx, "guardians.manage") ? (
                    <div className="flex items-center gap-2">
                      {/* Consent first: the account holder claims an invitation. The old
                          "type an e-mail address" shortcut no longer grants access. */}
                      <GenerateInviteButton guardianId={g.id} studentId={id} />
                    </div>
                  ) : "—"}
                </td>
                <td data-label="" className="right">
                  {can(ctx, "guardians.manage") && (
                    <ActionDialog 
                      action={editGuardianAction} 
                      title="Edit Guardian" 
                      trigger={<Pencil className="size-4" />} 
                      submitLabel={t("common.save")} 
                      triggerClassName="btn btn-ghost btn-sm text-muted hover:text-brand"
                    >
                      <input type="hidden" name="student_id" value={id} />
                      <input type="hidden" name="guardian_id" value={g.id} />
                      <TextField name="full_name" label={t("stu.guardianName")} defaultValue={g.full_name} required />
                      <SelectField 
                        name="relationship" 
                        label={t("stu.relationship")} 
                        required 
                        defaultValue={g.relationship} 
                        options={["mother", "father", "guardian", "grandparent", "sibling", "other"].map((r) => ({ value: r, label: t(`rel.${r}` as Key) }))} 
                      />
                      <TextField name="phone" type="tel" label={t("stu.guardianPhone")} defaultValue={g.phone ?? ""} hint={t("common.phoneHint")} />
                      <TextField name="email" type="email" label={t("stu.guardianEmail")} defaultValue={g.email ?? ""} />
                    </ActionDialog>
                  )}
                </td>
              </tr>))}
            </tbody></table></div>
        )}
      </Section>
    );
  }

  async function DocumentsTab() {
    // Same rule as above: both readers require `documents.view` and throw without it. The tab is
    // hidden from a caller who lacks the permission, but the mode transition can still land on
    // it (a pasted `?tab=documents`, or a permission revoked between renders), and that must be
    // an empty section, never a crash.
    if (!can(ctx, "documents.view")) return <EmptyState title={t("stu.noDocs")} description={t("files.noneHint")} />;
    const docs = await studentDocuments(ctx, id);
    const files = await filesForStudent(ctx, id);
    return (
      <Section title={t("stu.tab.documents")} description={t("stu.docsPrivate")}
        actions={can(ctx, "documents.manage") && <Link href={`/files?student=${id}`} className="btn btn-secondary btn-sm">{t("files.manage")}</Link>}>
        {docs.length === 0 && files.length === 0 ? <EmptyState title={t("stu.noDocs")} description={t("files.noneHint")} /> : (
          <ul className="divide-y divide-line/70">
            {files.map((f) => (
              <li key={f.id} className="flex items-center gap-3 px-5 py-3"><FileText className="size-5 text-muted" aria-hidden /><div className="min-w-0 flex-1"><p className="truncate text-[13.5px] font-medium"><a href={`/api/files/${f.id}?inline=1`} target="_blank" rel="noopener noreferrer" className="hover:text-brand hover:underline">{f.file_name}</a></p><p className="text-[12px] text-muted">{f.doc_type ? t(`doc.${f.doc_type}` as Key) : "—"} · {formatDateTime(f.created_at, df, ctx.lang, ctx.settings.timezone)}</p></div><span className="num text-[12px] text-muted">{(f.size_bytes / 1024).toFixed(0)} KB</span></li>
            ))}
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-5 py-3"><FileText className="size-5 text-muted" aria-hidden /><div className="min-w-0 flex-1"><p className="truncate text-[13.5px] font-medium">{d.file_name}</p><p className="text-[12px] text-muted">{t(`doc.${d.doc_type}` as Key)} · {formatDateTime(d.created_at, df, ctx.lang, ctx.settings.timezone)}</p></div></li>
            ))}
          </ul>
        )}
      </Section>
    );
  }

  async function HistoryTab() {
    const { enrollments, events } = await studentHistory(ctx, id);
    return (
      <div className="space-y-6">
        <Section title={t("stu.enrolmentHistory")}>
          {enrollments.length === 0 ? <EmptyState title={t("stu.noEnrolments")} /> : (
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("acad.year")}</th><th>{t("stu.class")}</th><th>{t("common.from")}</th><th>{t("common.to")}</th><th>{t("common.status")}</th></tr></thead>
              <tbody>{enrollments.map((e) => (
                <tr key={e.id}><td data-label={t("acad.year")}>{e.year_name}</td><td data-label={t("stu.class")}>{e.class_name}{e.stream_name ? ` ${e.stream_name}` : ""}</td>
                  <td data-label={t("common.from")} className="num text-[13px]">{formatDate(e.enrolled_on, df, ctx.lang)}</td><td data-label={t("common.to")} className="num text-[13px]">{formatDate(e.ended_on, df, ctx.lang)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={e.status} t={t} /></td></tr>))}
              </tbody></table></div>)}
        </Section>
        {can(ctx, "audit.view") && (
          <Section title={t("stu.changeLog")} description={t("stu.changeLogHint")}>
            {events.length === 0 ? <EmptyState title={t("dash.noActivity")} /> : (
              <ul className="divide-y divide-line/70">{events.map((e) => (
                <li key={e.id} className="px-5 py-3 text-[13.5px]"><span className="font-medium">{t(`audit.action.${e.action}` as Key)}</span> · <span className="text-muted">{formatDateTime(e.created_at, df, ctx.lang, ctx.settings.timezone)}</span>
                  {e.changed && e.changed.length > 0 && <p className="mt-0.5 text-[12px] text-muted">{t("audit.changed")}: {e.changed.join(", ")}</p>}</li>))}
              </ul>)}
          </Section>)}
      </div>
    );
  }
}