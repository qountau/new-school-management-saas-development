import { Download, Eye, FileText } from "lucide-react";
import { ActionDialog } from "@/components/ui/dialog";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { filesOverview } from "@/dal/files";
import { DOC_TYPES } from "@/dal/files";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDateTime } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { rows, withUser } from "@/lib/db";
import { UploadDialog } from "@/components/files/upload-dialog";
import { storageConfigured } from "@/dal/files";
import { deleteFileAction } from "./actions";

export default async function FilesPage({ searchParams }: { searchParams: Promise<{ student?: string }> }) {
  const ctx = await requireSchool("documents.view");
  const t = await getT();
  const sp = await searchParams;
  const { list } = await filesOverview(ctx, { studentId: sp.student });
  const manage = can(ctx, "documents.manage");
  const storageOn = storageConfigured();
  const students = manage ? await withUser(ctx.userId, (db) => rows<{ id: string; name: string; admission_number: string }>(db,
    `select id, first_name || ' ' || last_name as name, admission_number from public.students
     where school_id = $1 and status = 'active' order by lower(last_name), lower(first_name) limit 500`, [ctx.schoolId])) : [];

  return (
    <>
      <PageHeader title={t("files.title")} description={t("files.subtitle")}
        actions={manage && storageOn && (
          <UploadDialog defaultStudentId={sp.student} students={students.map((s) => ({ id: s.id, label: `${s.name} (${s.admission_number})` }))}
            docTypes={DOC_TYPES.map((d) => ({ value: d, label: t(`doc.${d}` as Key) }))} />
        )} />
      {manage && !storageOn && (
        <div role="status" className="mb-4 rounded-lg border border-warning/30 bg-warning-soft px-4 py-3 text-[13.5px]"><p className="font-medium">{t("files.storageOff")}</p><p className="mt-0.5 text-muted">{t("files.storageOffHint")}</p></div>
      )}
      <Section title={t("files.list")} description={t("files.listHint")}>
        {list.length === 0 ? <EmptyState title={t("files.none")} description={t("files.noneHint")} /> : (
          <div className="overflow-x-auto"><table className="data-table stack">
            <thead><tr>
              <th>{t("files.file")}</th><th>{t("files.docType")}</th><th>{t("nav.students")}</th>
              <th className="right">{t("files.size")}</th><th>{t("common.date")}</th><th className="right"><span className="sr-only">{t("common.actions")}</span></th>
            </tr></thead>
            <tbody>{list.map((f) => (
              <tr key={f.id}>
                <td data-label={t("files.file")} className="font-medium"><span className="inline-flex items-center gap-2"><FileText className="size-4 text-muted" aria-hidden />{f.file_name}</span></td>
                <td data-label={t("files.docType")}>{f.doc_type ? t(`doc.${f.doc_type}` as Key) : "—"}</td>
                <td data-label={t("nav.students")}>{f.student ?? t("files.schoolFile")}</td>
                <td data-label={t("files.size")} className="right num">{(f.size_bytes / 1024).toFixed(0)} KB</td>
                <td data-label={t("common.date")} className="num text-[13px]">{formatDateTime(f.created_at, ctx.settings.dateFormat, ctx.lang, ctx.settings.timezone)}</td>
                <td data-label="" className="right">
                  <span className="inline-flex items-center justify-end gap-1">
                  {f.mime_type !== "application/pdf" && f.mime_type !== "image/jpeg" && f.mime_type !== "image/png" ? null : <a href={`/api/files/${f.id}?inline=1`} target="_blank" rel="noopener noreferrer" className="btn btn-ghost btn-sm"><Eye className="size-4" aria-hidden />{t("files.view")}</a>}
                  <a href={`/api/files/${f.id}`} className="btn btn-ghost btn-sm"><Download className="size-4" aria-hidden />{t("files.download")}</a>
                  {manage && (
                    <ActionDialog action={deleteFileAction} variant="danger" title={t("files.delete")} description={t("files.deleteHint")}
                      trigger={t("files.delete")} submitLabel={t("files.delete")} triggerClassName="btn btn-ghost btn-sm">
                      <input type="hidden" name="id" value={f.id} />
                    </ActionDialog>
                  )}
                  </span>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>
    </>
  );
}

