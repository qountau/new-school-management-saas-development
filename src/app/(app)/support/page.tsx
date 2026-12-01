import Link from "next/link";
import { LifeBuoy, Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { ticketsOverview, TICKET_STATUSES } from "@/dal/support";
import { getT, requireSchool } from "@/lib/context";
import { formatDate } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { page as pageNum } from "@/lib/validation";
import { createTicketAction } from "./actions";

export default async function SupportPage({ searchParams }: { searchParams: Promise<{ status?: string; page?: string }> }) {
  const ctx = await requireSchool();
  const t = await getT();
  const sp = await searchParams;
  const f = { status: sp.status, page: pageNum(sp.page) };
  const { list, total } = await ticketsOverview(ctx, f);
  const df = ctx.settings.dateFormat;

  return (
    <>
      <PageHeader title={t("sup.title")} description={t("sup.subtitle")}
        actions={(
          <ActionDialog action={createTicketAction} title={t("sup.new")} trigger={<><Plus className="size-4" aria-hidden />{t("sup.new")}</>} submitLabel={t("sup.submit")} triggerClassName="btn btn-primary btn-sm">
            <TextField name="subject" label={t("sup.subjectField")} required maxLength={160} />
            <TextAreaField name="body" label={t("sup.body")} required maxLength={4000} hint={t("sup.bodyHint")} />
            <SelectField name="category" label={t("sup.category")} required defaultValue="technical"
              options={(["billing", "technical", "data", "training", "other"] as const).map((c) => ({ value: c, label: t(`sup.cat.${c}` as Key) }))} />
            <SelectField name="priority" label={t("sup.priority")} required defaultValue="normal"
              options={(["low", "normal", "high"] as const).map((p) => ({ value: p, label: t(`sup.pri.${p}` as Key) }))} />
          </ActionDialog>
        )} />
      <div className="mb-4 flex flex-wrap gap-2">
        <Link href="/support" className={`btn btn-sm ${!f.status ? "btn-secondary" : "btn-ghost"}`}>{t("common.allStatuses")}</Link>
        {TICKET_STATUSES.map((s) => (
          <Link key={s} href={`/support?status=${s}`} className={`btn btn-sm ${f.status === s ? "btn-secondary" : "btn-ghost"}`}>{t(`sup.status.${s}` as Key)}</Link>
        ))}
      </div>
      <Section title={t("sup.tickets")} description={t("sup.ticketsHint")}>
        {list.length === 0 ? <EmptyState title={t("sup.none")} description={t("sup.noneHint")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack">
              <thead><tr>
                <th className="num">#</th><th>{t("sup.subjectField")}</th><th>{t("sup.category")}</th>
                <th>{t("common.status")}</th><th>{t("common.date")}</th><th className="right">{t("sup.replies")}</th>
              </tr></thead>
              <tbody>{list.map((tk) => (
                <tr key={tk.id}>
                  <td data-label="#" className="num text-[13px]">{tk.ticket_number}</td>
                  <td data-label={t("sup.subjectField")} className="font-medium"><Link href={`/support/${tk.id}`} className="hover:text-brand">{tk.subject}</Link></td>
                  <td data-label={t("sup.category")}>{t(`sup.cat.${tk.category}` as Key)}</td>
                  <td data-label={t("common.status")}><StatusBadge status={tk.status === "in_progress" ? "under_review" : tk.status === "resolved" ? "accepted" : tk.status === "closed" ? "inactive" : "pending"} t={t} /></td>
                  <td data-label={t("common.date")} className="num text-[13px]">{formatDate(tk.created_at, df, ctx.lang)}</td>
                  <td data-label={t("sup.replies")} className="right num">{tk.replies}</td>
                </tr>
              ))}</tbody>
            </table></div>
            <Pagination page={f.page} total={total} pageSize={20} params={{ status: f.status }} basePath="/support" t={t} />
          </>
        )}
      </Section>
      <p className="mt-4 flex items-center gap-2 text-[13px] text-muted"><LifeBuoy className="size-4" aria-hidden />{t("sup.footerNote")}</p>
    </>
  );
}

