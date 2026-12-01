import Link from "next/link";
import { Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, SubmitButton, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { examsOverview } from "@/dal/exams";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { createExamAction, setExamStatusAction } from "./actions";

const STATUS_OPTIONS = {
  draft: ["pending"],
  pending: ["approved"],
  approved: ["published"],
} as const;

export default async function ExamsPage() {
  const ctx = await requireSchool(["results.view", "results.enter_marks"]);
  const t = await getT();
  const { exams, year, subjects } = await examsOverview(ctx);
  const enter = can(ctx, "results.enter_marks");
  const approve = can(ctx, "results.approve");
  const df = ctx.settings.dateFormat;

  return (
    <>
      <PageHeader title={t("exam.title")} description={t("exam.subtitle")}
        actions={enter && (
          <ActionDialog action={createExamAction} title={t("exam.add")} trigger={<><Plus className="size-4" aria-hidden />{t("exam.add")}</>} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
            <TextField name="name" label={t("common.name")} required placeholder="Mid-term 1" />
            <SelectField name="kind" label={t("exam.kind")} required options={(["cat", "midterm", "exam", "final"] as const).map((k) => ({ value: k, label: t(`exam.kind.${k}` as Key) }))} />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField name="held_on" type="date" label={t("exam.heldOn")} required />
              <TextField name="max_marks" type="number" min={1} max={1000} step="0.5" label={t("exam.maxMarks")} required defaultValue={100} />
            </div>
          </ActionDialog>
        )} />
      {!year ? (
        <div className="panel"><EmptyState title={t("exam.noYear")} description={t("exam.noYearHint")} /></div>
      ) : exams.length === 0 ? (
        <div className="panel"><EmptyState title={t("exam.none")} description={t("exam.noneHint")} /></div>
      ) : (
        <>
          <Section title={t("exam.list")} description={t("exam.listHint")}>
            <div className="overflow-x-auto"><table className="data-table stack">
              <thead><tr>
                <th>{t("common.name")}</th><th>{t("exam.kind")}</th><th>{t("exam.heldOn")}</th>
                <th className="right">{t("exam.marksEntered")}</th><th>{t("common.status")}</th>
                <th className="right"><span className="sr-only">{t("common.actions")}</span></th>
              </tr></thead>
              <tbody>{exams.map((e) => {
                const next = (STATUS_OPTIONS as Record<string, readonly string[]>)[e.status] ?? [];
                return (
                  <tr key={e.id}>
                    <td data-label={t("common.name")} className="font-medium">
                      {enter ? <Link href={`/exams/${e.id}`} className="hover:text-brand">{e.name}</Link> : e.name}
                      <span className="num ml-2 text-[12px] text-muted">{e.entered}</span>
                    </td>
                    <td data-label={t("exam.kind")}>{t(`exam.kind.${e.kind}` as Key)}</td>
                    <td data-label={t("exam.heldOn")} className="num text-[13px]">{formatDate(e.held_on, df, ctx.lang)}</td>
                    <td data-label={t("exam.marksEntered")} className="right num">{e.entered}</td>
                    <td data-label={t("common.status")}><StatusBadge status={e.status} t={t} /></td>
                    <td data-label="" className="right">
                      {next.length > 0 && ((e.status === "draft" && enter) || approve) ? (
                        <ActionDialog action={setExamStatusAction} title={t("exam.advanceTitle")} description={t("exam.advanceHint")} trigger={t("exam.advance")} submitLabel={t("common.save")} triggerClassName="btn btn-ghost btn-sm">
                          <input type="hidden" name="exam_id" value={e.id} />
                          <input type="hidden" name="status" value={next[0]} />
                          <p className="text-[13.5px] text-muted">{t(`exam.to.${next[0]}` as Key)}</p>
                        </ActionDialog>
                      ) : "—"}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          </Section>
          {enter && subjects.length > 0 && (
            <Section title={t("exam.enter")} description={t("exam.enterHint")} className="mt-6">
              <form method="get" action="/exams/entry" className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-end">
                <div className="flex-1"><SelectField name="exam" label={t("exam.selectExam")} required placeholder={t("common.select")} options={exams.filter((e) => e.status === "draft").map((e) => ({ value: e.id, label: `${e.name} (${t(`exam.kind.${e.kind}` as Key)})` }))} /></div>
                <div className="flex-1"><SelectField name="subject" label={t("acad.subject")} required placeholder={t("common.select")} options={subjects.map((s) => ({ value: s.id, label: s.name }))} /></div>
                <button type="submit" className="btn btn-primary">{t("exam.openSheet")}</button>
              </form>
            </Section>
          )}
        </>
      )}
    </>
  );
}

