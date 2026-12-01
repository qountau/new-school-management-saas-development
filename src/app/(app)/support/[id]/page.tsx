import Link from "next/link";
import { notFound } from "next/navigation";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { TextAreaField } from "@/components/ui/Form";
import { ActionForm, SubmitButton } from "@/components/ui/Form";
import { PageHeader, Section } from "@/components/ui/Blocks";
import { ticketDetail } from "@/dal/support";
import { getT, requireSchool } from "@/lib/context";
import { formatDateTime } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { isUuid } from "@/dal/guard";
import { closeTicketAction, replyTicketAction } from "../actions";

const BADGE: Record<string, string> = { open: "pending", in_progress: "under_review", resolved: "accepted", closed: "inactive" };

export default async function TicketDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSchool();
  const t = await getT();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const data = await ticketDetail(ctx, id);
  if (!data) notFound();
  const { ticket, replies } = data;
  const open = ticket.status === "open" || ticket.status === "in_progress";

  return (
    <>
      <PageHeader title={`#${ticket.ticket_number} · ${ticket.subject}`}
        description={`${t(`sup.cat.${ticket.category}` as Key)} · ${t(`sup.pri.${ticket.priority}` as Key)} · ${t("sup.createdOn")} ${formatDateTime(ticket.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}`}
        actions={<>
          <StatusBadge status={BADGE[ticket.status] ?? "pending"} t={t} />
          <Link href="/support" className="btn btn-secondary btn-sm">{t("common.back")}</Link>
        </>} />
      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <div className="space-y-6">
          <Section title={t("sup.originalMessage")}>
            <div className="whitespace-pre-line px-5 py-4 text-[14px]">{ticket.body}</div>
          </Section>
          {replies.length > 0 && (
            <Section title={t("sup.conversation")} description={t("sup.repliesCount", { n: replies.length })}>
              <ul className="divide-y divide-line/70">{replies.map((r) => (
                <li key={r.id} className={`px-5 py-4 ${r.from_platform ? "bg-sage/40" : ""}`}>
                  <p className="text-[13px] font-semibold">{r.author ?? t("common.system")} {r.from_platform && <span className="badge badge-info ml-1">{t("sup.platformStaff")}</span>}</p>
                  <p className="mt-1 whitespace-pre-line text-[13.5px]">{r.body}</p>
                  <p className="mt-1.5 text-[12px] text-muted">{formatDateTime(r.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}</p>
                </li>
              ))}</ul>
            </Section>
          )}
          {open && (
            <Section title={t("sup.replyTitle")} description={t("sup.replyHint")}>
              <ActionForm action={replyTicketAction} className="grid gap-4 p-5" resetOnSuccess>
                <input type="hidden" name="ticket_id" value={ticket.id} />
                <TextAreaField name="body" label={t("sup.reply")} required maxLength={4000} />
                <div><SubmitButton>{t("sup.replySend")}</SubmitButton></div>
              </ActionForm>
            </Section>
          )}
        </div>
        <div className="space-y-6">
          <Section title={t("sup.detailsTitle")}>
            <dl className="divide-y divide-line/70">
              {([
                ["sup.category", t(`sup.cat.${ticket.category}` as Key)],
                ["sup.priority", t(`sup.pri.${ticket.priority}` as Key)],
                ["common.status", t(`sup.status.${ticket.status}` as Key)],
                ["sup.author", ticket.author ?? "—"],
                ["sup.updated", formatDateTime(ticket.updated_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)],
              ] as [Key, string][]).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 px-5 py-3 text-[13.5px]"><dt className="text-muted">{t(k)}</dt><dd className="text-right font-medium">{v}</dd></div>
              ))}
            </dl>
          </Section>
          {open && (
            <Section title={t("sup.closeTitle")} description={t("sup.closeHint")}>
              <div className="flex flex-col gap-2 p-5">
                <ActionDialog action={closeTicketAction} title={t("sup.closeTitle")} description={t("sup.resolvedHint")} trigger={t("sup.markResolved")} submitLabel={t("sup.markResolved")} triggerClassName="btn btn-secondary">
                  <input type="hidden" name="ticket_id" value={ticket.id} />
                  <input type="hidden" name="status" value="resolved" />
                </ActionDialog>
                <ActionDialog action={closeTicketAction} variant="danger" title={t("sup.closeTitle")} description={t("sup.closedHint")} trigger={t("sup.closeTicket")} submitLabel={t("sup.closeTicket")} triggerClassName="btn btn-ghost btn-sm">
                  <input type="hidden" name="ticket_id" value={ticket.id} />
                  <input type="hidden" name="status" value="closed" />
                </ActionDialog>
              </div>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
