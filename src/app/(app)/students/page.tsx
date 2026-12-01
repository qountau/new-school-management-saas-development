/* eslint-disable @next/next/no-html-link-for-pages -- these anchors are CSV downloads, not pages */
import Link from "next/link";
import { Download, Plus, Search } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { Avatar, EmptyState, Pagination, PageHeader, Section, SortTh } from "@/components/ui/Blocks";
import { listStudents, STUDENT_STATUSES } from "@/dal/students";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate, fullName } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { page as parsePage, PAGE_SIZE } from "@/lib/validation";

type SP = { q?: string; status?: string; class?: string; sort?: string; dir?: string; page?: string };

export default async function StudentsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await requireSchool();
  const t = await getT();
  const sp = await searchParams;
  const page = parsePage(sp.page);
  const { list, total, classes } = await listStudents(ctx, { q: sp.q, status: sp.status, classId: sp.class, sort: sp.sort, dir: sp.dir, page });
  const staff = can(ctx, "students.view");
  const params = { q: sp.q, status: sp.status, class: sp.class, sort: sp.sort, dir: sp.dir };
  const filtered = !!(sp.q || sp.status || sp.class);

  return (
    <>
      <PageHeader
        title={staff ? t("stu.title") : t("nav.myChildren")}
        description={staff ? t("stu.subtitle") : t("stu.parentSubtitle")}
        actions={<>
          {can(ctx, "reports.export") && <a href="/api/export/students" className="btn btn-secondary"><Download className="size-4" aria-hidden />{t("common.exportCsv")}</a>}
          {can(ctx, "students.create") && <Link href="/students/new" className="btn btn-primary"><Plus className="size-4" aria-hidden />{t("stu.add")}</Link>}
        </>}
      />
      <Section>
        {staff && (
          <form method="get" className="flex flex-col gap-3 border-b border-line p-4 sm:flex-row sm:items-end">
            <div className="relative flex-1">
              <label htmlFor="q" className="sr-only">{t("common.search")}</label>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <input id="q" name="q" defaultValue={sp.q} placeholder={t("stu.searchPlaceholder")} className="input pl-9" />
            </div>
            <div className="sm:w-44">
              <label htmlFor="class" className="sr-only">{t("stu.class")}</label>
              <select id="class" name="class" defaultValue={sp.class ?? ""} className="input"><option value="">{t("stu.allClasses")}</option>{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            </div>
            <div className="sm:w-40">
              <label htmlFor="status" className="sr-only">{t("common.status")}</label>
              <select id="status" name="status" defaultValue={sp.status ?? ""} className="input"><option value="">{t("common.allStatuses")}</option>{STUDENT_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}` as Key)}</option>)}</select>
            </div>
            <div className="flex gap-2">
              <button className="btn btn-primary" type="submit">{t("common.filter")}</button>
              {filtered && <Link href="/students" className="btn btn-secondary">{t("common.clear")}</Link>}
            </div>
          </form>
        )}
        {list.length === 0 ? (
          <EmptyState
            title={filtered ? t("common.noResults") : t("stu.emptyTitle")}
            description={filtered ? t("common.noResultsHint") : staff ? t("stu.emptyHint") : t("dash.noChildrenHint")}
            action={!filtered && can(ctx, "students.create") ? <Link href="/students/new" className="btn btn-primary">{t("stu.add")}</Link> : undefined}
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="data-table stack">
                <caption className="sr-only">{t("stu.title")}</caption>
                <thead>
                  <tr>
                    <SortTh label={t("stu.student")} field="name" sort={sp.sort} dir={sp.dir} basePath="/students" params={params} />
                    <SortTh label={t("stu.admissionNo")} field="admission" sort={sp.sort} dir={sp.dir} basePath="/students" params={params} />
                    <SortTh label={t("stu.class")} field="class" sort={sp.sort} dir={sp.dir} basePath="/students" params={params} />
                    <th scope="col">{t("stu.dob")}</th>
                    <SortTh label={t("common.status")} field="status" sort={sp.sort} dir={sp.dir} basePath="/students" params={params} />
                  </tr>
                </thead>
                <tbody>
                  {list.map((s) => (
                    <tr key={s.id}>
                      <td data-label={t("stu.student")}>
                        <Link href={`/students/${s.id}`} className="flex items-center gap-3 font-medium hover:text-brand">
                          <Avatar name={fullName(s)} size={32} />{fullName(s)}
                        </Link>
                      </td>
                      <td data-label={t("stu.admissionNo")} className="num text-[13px]">{s.admission_number}</td>
                      <td data-label={t("stu.class")}>{s.class_name ? `${s.class_name}${s.stream_name ? ` ${s.stream_name}` : ""}` : <span className="text-muted">{t("common.notEnrolled")}</span>}</td>
                      <td data-label={t("stu.dob")} className="num text-[13px]">{formatDate(s.date_of_birth, ctx.settings.dateFormat, ctx.lang)}</td>
                      <td data-label={t("common.status")}><StatusBadge status={s.status} t={t} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={page} total={total} pageSize={PAGE_SIZE} params={params} basePath="/students" t={t} />
          </>
        )}
      </Section>
    </>
  );
}

