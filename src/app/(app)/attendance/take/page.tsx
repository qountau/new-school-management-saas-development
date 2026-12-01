import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/ui/Form";
import { StatusBadge } from "@/components/ui/Badge";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { ATT_STATUSES, roster } from "@/dal/attendance";
import { isUuid } from "@/dal/guard";
import { getT, requireSchool } from "@/lib/context";
import { formatDate, fullName, todayIn } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { saveAttendanceAction } from "../actions";

export default async function TakeAttendancePage({ searchParams }: { searchParams: Promise<{ class?: string; stream?: string; date?: string }> }) {
  const ctx = await requireSchool("attendance.record");
  const t = await getT();
  const sp = await searchParams;
  const today = todayIn(ctx.settings.timezone);
  if (!isUuid(sp.class)) redirect("/attendance");
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) && sp.date <= today ? sp.date : today;
  const stream = isUuid(sp.stream) ? sp.stream : null;
  const data = await roster(ctx, sp.class, stream, date);
  if (!data) redirect("/attendance");
  const title = `${data.className}${data.streamName ? ` ${data.streamName}` : ""}`;

  return (
    <>
      <PageHeader title={t("att.takeFor", { c: title })} description={formatDate(date, ctx.settings.dateFormat, ctx.lang)} actions={<Link href="/attendance" className="btn btn-secondary">{t("common.back")}</Link>} />
      {data.students.length === 0 ? <div className="panel"><EmptyState title={t("att.noStudents")} description={t("att.noStudentsHint")} /></div> : data.submitted ? (
        <Section title={t("att.submittedTitle")} description={t("att.submittedHint")}>
          <ul className="divide-y divide-line/70">{data.students.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-3 px-5 py-3"><span className="text-[13.5px] font-medium">{fullName(s)} <span className="num ml-1 text-[12px] font-normal text-muted">{s.admission_number}</span></span>{s.status ? <StatusBadge status={s.status} t={t} /> : <span className="text-[12px] text-muted">—</span>}</li>))}
          </ul>
        </Section>
      ) : (
        <ActionForm action={saveAttendanceAction} className="panel">
          <input type="hidden" name="class_id" value={sp.class} /><input type="hidden" name="date" value={date} />{stream && <input type="hidden" name="stream_id" value={stream} />}
          <p className="border-b border-line px-5 py-3 text-[13px] text-muted">{t("att.defaultPresent")}</p>
          <ul className="divide-y divide-line/70">
            {data.students.map((s) => (
              <li key={s.id} className="flex flex-col gap-3 px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
                <span className="text-[14px] font-medium">{fullName(s)} <span className="num ml-1 text-[12px] font-normal text-muted">{s.admission_number}</span></span>
                <fieldset className="flex gap-1 rounded-[10px] bg-canvas p-1">
                  <legend className="sr-only">{fullName(s)}</legend>
                  {ATT_STATUSES.map((st) => (
                    <label key={st} className="relative flex-1 sm:flex-none">
                      <input type="radio" name={`status_${s.id}`} value={st} defaultChecked={st === "present"} className="peer sr-only" />
                      <span className={`block cursor-pointer rounded-[7px] px-3 py-1.5 text-center text-[13px] font-medium text-muted transition-colors duration-150 hover:text-ink peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-brand ${st === "absent" ? "peer-checked:bg-danger peer-checked:text-white" : st === "late" ? "peer-checked:bg-warning peer-checked:text-white" : st === "excused" ? "peer-checked:bg-info peer-checked:text-white" : "peer-checked:bg-brand peer-checked:text-white"}`}>{t(`status.${st}` as Key)}</span>
                    </label>
                  ))}
                </fieldset>
              </li>
            ))}
          </ul>
          <div className="sticky bottom-16 flex items-center justify-between gap-3 border-t border-line bg-surface/95 px-5 py-3 backdrop-blur lg:bottom-0">
            <p className="text-[13px] text-muted">{t("att.studentsCount", { n: data.students.length })}</p>
            <SubmitButton>{t("att.submit")}</SubmitButton>
          </div>
        </ActionForm>
      )}
    </>
  );
}

