import Link from "next/link";
import { EmptyState, PageHeader, Pagination, Section } from "@/components/ui/Blocks";
import { auditData } from "@/dal/admin";
import { getT, requireSchool } from "@/lib/context";
import { formatDateTime } from "@/lib/format";
import { hasKey, type Key } from "@/lib/i18n";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ entity?: string; page?: string }> }) {
  const ctx = await requireSchool("audit.view");
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const d = await auditData(ctx, { page, entity: sp.entity });
  const label = (prefix: string, v: string) => (hasKey(`${prefix}.${v}`) ? t(`${prefix}.${v}` as Key) : v);
  return (
    <>
      <PageHeader title={t("audit.title")} description={t("audit.subtitle")} />
      <Section>
        <form method="get" className="flex gap-3 border-b border-line p-4">
          <select name="entity" aria-label={t("audit.entity")} defaultValue={sp.entity ?? ""} className="input sm:w-64"><option value="">{t("audit.allEntities")}</option>{d.entities.map((e) => <option key={e.entity_type} value={e.entity_type}>{label("audit.entity", e.entity_type)}</option>)}</select>
          <button className="btn btn-primary" type="submit">{t("common.filter")}</button>{sp.entity && <Link href="/audit" className="btn btn-secondary">{t("common.clear")}</Link>}
        </form>
        {d.list.length === 0 ? <EmptyState title={t("dash.noActivity")} /> : (
          <>
            <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("common.date")}</th><th>{t("audit.actor")}</th><th>{t("audit.action")}</th><th>{t("audit.entity")}</th><th>{t("audit.details")}</th></tr></thead>
              <tbody>{d.list.map((a) => (
                <tr key={a.id}><td data-label={t("common.date")} className="num whitespace-nowrap text-[13px]">{formatDateTime(a.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}</td>
                  <td data-label={t("audit.actor")}>{a.actor ?? t("common.system")}</td><td data-label={t("audit.action")}>{label("audit.action", a.action)}</td><td data-label={t("audit.entity")}>{label("audit.entity", a.entity_type)}</td>
                  <td data-label={t("audit.details")} className="text-[12.5px] text-muted">{a.reason ?? (a.changed && a.changed.length ? `${t("audit.changed")}: ${a.changed.join(", ")}` : "—")}</td></tr>))}
              </tbody></table></div>
            <Pagination page={page} total={d.total} pageSize={PAGE_SIZE} params={{ entity: sp.entity }} basePath="/audit" t={t} />
          </>)}
      </Section>
      <p className="mt-3 text-[12.5px] text-muted">{t("audit.privacyNote")}</p>
    </>
  );
}

