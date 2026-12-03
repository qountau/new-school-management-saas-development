import { Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { outboxOverview } from "@/dal/communication";
import { getT, requireSchool } from "@/lib/context";
import { formatDateTime, formatPhone } from "@/lib/format";
import { page as pageNum } from "@/lib/validation";
import { one, rows, withUser } from "@/lib/db";
import { sendMessageAction } from "../announcements/actions";
import type { Key } from "@/lib/i18n";

export default async function MessagesPage({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; page?: string }> }) {
  const ctx = await requireSchool("messages.send");
  const t = await getT();
  const sp = await searchParams;
  const f = { q: sp.q?.trim() || undefined, status: sp.status, page: pageNum(sp.page) };
  const { list, total } = await outboxOverview(ctx, f);

  // Compose options: students with guardians, for the send dialog.
  const students = await withUser(ctx.userId, (db) => rows<{ id: string; name: string; admission_number: string; guardians: number }>(db,
    `select st.id, st.first_name || ' ' || st.last_name as name, st.admission_number,
            (select count(*)::int from public.student_guardians sg where sg.school_id = st.school_id and sg.student_id = st.id) as guardians
     from public.students st where st.school_id = $1 and st.status = 'active' and exists (
       select 1 from public.student_guardians sg where sg.school_id = st.school_id and sg.student_id = st.id)
     order by lower(st.last_name), lower(st.first_name) limit 500`, [ctx.schoolId]));

  const params = { q: f.q, status: f.status };
  return (
    <>
      <PageHeader title={t("msg.title")} description={t("msg.subtitle")}
        actions={students.length > 0 && (
          <ActionDialog action={sendMessageAction} title={t("msg.compose")} trigger={<><Plus className="size-4" aria-hidden />{t("msg.compose")}</>} submitLabel={t("msg.send")} triggerClassName="btn btn-primary btn-sm">
            <SelectField name="student_id" label={t("msg.toStudent")} required placeholder={t("common.select")}
              options={students.map((s) => ({ value: s.id, label: `${s.name} (${s.admission_number})` }))} />
            <TextField name="subject" label={t("msg.subjectField")} required maxLength={160} />
            <TextAreaField name="body" label={t("ann.body")} required maxLength={2000} />
            <SelectField name="channel" label={t("msg.channel")} required defaultValue="sms"
              options={[{ value: "sms", label: t("msg.channel.sms") }, { value: "email", label: t("msg.channel.email") }]} />
          </ActionDialog>
        )} />
      <Section title={t("msg.outbox")} description={t("msg.outboxHint")}>
        {list.length === 0 ? <EmptyState title={t("msg.none")} description={t("msg.noneHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack">
              <thead><tr>
                <th>{t("msg.subjectField")}</th><th>{t("nav.students")}</th><th>{t("stu.guardianName")}</th>
                <th>{t("msg.channel")}</th><th>{t("common.status")}</th><th>{t("common.date")}</th>
              </tr></thead>
              <tbody>{list.map((m) => (
                <tr key={m.id}>
                  <td data-label={t("msg.subjectField")} className="font-medium">{m.subject}</td>
                  <td data-label={t("nav.students")}>{m.student ?? "—"}</td>
                  <td data-label={t("stu.guardianName")}>{m.guardian ?? "—"}{m.phone && <span className="num ml-1 text-[12px] text-muted">{formatPhone(m.phone)}</span>}</td>
                  <td data-label={t("msg.channel")}>{t(`msg.channel.${m.channel}` as Key)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={m.status === "queued" || m.status === "processing" || m.status === "ambiguous" ? "pending" : m.status === "sent" || m.status === "accepted" ? "accepted" : "rejected"} t={t} /></td>
                  <td data-label={t("common.date")} className="num text-[13px]">{formatDateTime(m.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}</td>
                </tr>
              ))}</tbody>
            </table></div>
            <Pagination page={f.page} total={total} pageSize={20} params={params} basePath="/messages" t={t} />
          </>
        )}
      </Section>
    </>
  );
}

