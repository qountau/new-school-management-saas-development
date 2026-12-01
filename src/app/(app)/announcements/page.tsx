import { Megaphone, Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { CheckField, SelectField, TextAreaField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { announcementsOverview, publishedAnnouncements } from "@/dal/communication";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, formatDateTime } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { createAnnouncementAction, deleteAnnouncementAction, publishAnnouncement } from "./actions";

export default async function AnnouncementsPage() {
  const ctx = await requireSchool();
  const t = await getT();
  const manage = can(ctx, "announcements.manage");
  const { mine } = manage ? await announcementsOverview(ctx) : { mine: [] };
  const { list } = await publishedAnnouncements(ctx);
  const df = ctx.settings.dateFormat;

  return (
    <>
      <PageHeader title={t("ann.title")} description={t("ann.subtitle")}
        actions={manage && (
          <ActionDialog action={createAnnouncementAction} title={t("ann.add")} trigger={<><Plus className="size-4" aria-hidden />{t("ann.add")}</>} submitLabel={t("ann.publishBtn")} triggerClassName="btn btn-primary btn-sm">
            <TextField name="title" label={t("ann.titleField")} required maxLength={160} />
            <TextAreaField name="body" label={t("ann.body")} required maxLength={4000} />
            <SelectField name="audience" label={t("ann.audience")} required defaultValue="all"
              options={(["all", "staff", "guardians"] as const).map((a) => ({ value: a, label: t(`ann.aud.${a}` as Key) }))} />
            <TextField name="publish_on" type="date" label={t("ann.publishOn")} hint={t("ann.publishOnHint")} />
            <CheckField name="draft" label={t("ann.saveDraft")} />
          </ActionDialog>
        )} />

      {manage && (
        <Section title={t("ann.manageTitle")} className="mb-6">
          {mine.length === 0 ? <EmptyState title={t("ann.none")} description={t("ann.noneHint")} /> : (
            <ul className="divide-y divide-line/70">{mine.map((a) => (
              <li key={a.id} className="flex items-start gap-3 px-5 py-4">
                <Megaphone className="mt-0.5 size-5 shrink-0 text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-[14px] font-semibold">{a.title}</p>
                    <StatusBadge status={a.status === "published" ? "accepted" : "pending"} t={t} />
                    <span className="badge badge-neutral">{t(`ann.aud.${a.audience}` as Key)}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[13px] text-muted">{a.body}</p>
                  <p className="mt-1.5 text-[12px] text-muted">{a.author ?? t("common.system")} · {formatDate(a.publish_on, df, ctx.lang)}</p>
                </div>
                <div className="flex shrink-0 gap-1">
                  {a.status === "draft" && (
                    <form action={publishAnnouncement}>
                      <input type="hidden" name="id" value={a.id} />
                      <button type="submit" className="btn btn-secondary btn-sm">{t("ann.publishBtn")}</button>
                    </form>
                  )}
                  <ActionDialog action={deleteAnnouncementAction} variant="danger" title={t("ann.delete")} description={t("ann.deleteHint")}
                    trigger={t("common.cancel")} submitLabel={t("ann.delete")} triggerClassName="btn btn-ghost btn-sm">
                    <input type="hidden" name="id" value={a.id} />
                  </ActionDialog>
                </div>
              </li>
            ))}</ul>
          )}
        </Section>
      )}

      <Section title={t("ann.publishedTitle")} description={t("ann.publishedHint")}>
        {list.length === 0 ? <EmptyState title={t("ann.nonePublished")} /> : (
          <ul className="divide-y divide-line/70">{list.map((a) => (
            <li key={a.id} className="px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[14.5px] font-semibold">{a.title}</p>
                <span className="badge badge-neutral">{t(`ann.aud.${a.audience}` as Key)}</span>
              </div>
              <p className="mt-1 whitespace-pre-line text-[13.5px]">{a.body}</p>
              <p className="mt-1.5 text-[12px] text-muted">{a.author ?? t("common.system")} · {formatDateTime(a.publish_on, df, ctx.lang, ctx.settings.timezone)}</p>
            </li>
          ))}</ul>
        )}
      </Section>
    </>
  );
}

