import Link from "next/link";
import { Bell } from "lucide-react";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { myNotifications } from "@/dal/notifications";
import { getT, requireUser } from "@/lib/context";
import { formatDateTime } from "@/lib/format";
import { markRead } from "./actions";

export default async function NotificationsPage() {
  const ctx = await requireUser();
  const t = await getT();
  const list = await myNotifications(ctx);
  const unread = list.filter((n) => !n.read_at).length;

  return (
    <>
      <PageHeader title={t("ntf.title")} description={t("ntf.subtitle")}
        actions={unread > 0 && (
          <form action={markRead}>
            <input type="hidden" name="id" value="all" />
            <button type="submit" className="btn btn-secondary btn-sm">{t("ntf.markAllRead")}</button>
          </form>
        )} />
      <Section title={t("ntf.inbox")}>
        {list.length === 0 ? <EmptyState title={t("ntf.none")} description={t("ntf.noneHint")} /> : (
          <ul className="divide-y divide-line/70">{list.map((n) => (
            <li key={n.id} className={`flex items-start gap-3 px-5 py-4 ${n.read_at ? "" : "bg-sage/40"}`}>
              <Bell className={`mt-0.5 size-5 shrink-0 ${n.read_at ? "text-muted" : "text-brand"}`} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-semibold">{n.title}</p>
                <p className="mt-0.5 line-clamp-2 text-[13px] text-muted">{n.body}</p>
                <p className="mt-1 text-[12px] text-muted">{formatDateTime(n.created_at, ctx.settings?.dateFormat ?? "dd/MM/yyyy", ctx.lang, ctx.settings?.timezone)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {n.link && <Link href={n.link} className="btn btn-ghost btn-sm">{t("common.open")}</Link>}
                {!n.read_at && (
                  <form action={markRead}>
                    <input type="hidden" name="id" value={n.id} />
                    <button type="submit" className="btn btn-ghost btn-sm">{t("ntf.markRead")}</button>
                  </form>
                )}
              </div>
            </li>
          ))}</ul>
        )}
      </Section>
    </>
  );
}

