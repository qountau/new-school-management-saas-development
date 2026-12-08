import { Plus } from "lucide-react";
import { StatusBadge } from "@/components/ui/Badge";
import { ActionDialog } from "@/components/ui/dialog";
import { ActionForm, CheckField, SelectField, SubmitButton, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section, Tabs } from "@/components/ui/Blocks";
import { academicOverview } from "@/dal/academics";
import { can, getT, requireSchool } from "@/lib/context";
import { formatDate } from "@/lib/format";
import Link from "next/link";
import { assignTeacherAction, attachSubjectAction, createClassAction, createStreamAction, createSubjectAction, createTermAction, createYearAction, setCurrentTermAction, setCurrentYearAction } from "./actions";

const TABS = ["years", "classes", "subjects", "teachers"] as const;

export default async function AcademicsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const ctx = await requireSchool("academics.view");
  const t = await getT();
  const sp = await searchParams;
  const tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as (typeof TABS)[number]) : "years";
  const d = await academicOverview(ctx);
  const manage = can(ctx, "academics.manage");
  // Grading scales are reference data, not structure, so they live under Settings →
  // Academics. A headmaster looking at the calendar is the person most likely to want
  // them, so the way there starts here.
  const manageGrading = can(ctx, "academics.manage_grading");
  const df = ctx.settings.dateFormat;
  const plus = (label: string) => <><Plus className="size-4" aria-hidden />{label}</>;
  const tabs = TABS.map((x) => ({ id: x, href: `/academics?tab=${x}`, label: t(`acad.tab.${x}` as never) }));

  return (
    <>
      <PageHeader title={t("acad.title")} description={t("acad.subtitle")} />
      {manageGrading && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-3">
          <p className="text-sm text-muted">{t("gs.hubHint")}</p>
          <Link href="/settings/academics/grading" className="btn btn-ghost btn-sm">{t("nav.gradingScale")}</Link>
        </div>
      )}
      <Tabs items={tabs} current={tab} />

      {tab === "years" && (
        <div className="space-y-6">
          {manage && (
            <div className="flex flex-wrap gap-2">
              <ActionDialog action={createYearAction} title={t("acad.addYear")} trigger={plus(t("acad.addYear"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
                <TextField name="name" label={t("common.name")} required placeholder="2026" />
                <div className="grid gap-4 sm:grid-cols-2"><TextField name="starts_on" type="date" label={t("common.from")} required /><TextField name="ends_on" type="date" label={t("common.to")} required /></div>
                <CheckField name="is_current" label={t("acad.makeCurrent")} />
              </ActionDialog>
              {d.years.length > 0 && (
                <ActionDialog action={createTermAction} title={t("acad.addTerm")} trigger={plus(t("acad.addTerm"))} submitLabel={t("common.save")}>
                  <SelectField name="academic_year_id" label={t("acad.year")} required placeholder={t("common.select")} options={d.years.map((y) => ({ value: y.id, label: y.name }))} />
                  <div className="grid gap-4 sm:grid-cols-2"><TextField name="name" label={t("common.name")} required placeholder="Term 1" /><TextField name="term_number" type="number" min={1} max={6} label={t("acad.termNumber")} required /></div>
                  <div className="grid gap-4 sm:grid-cols-2"><TextField name="starts_on" type="date" label={t("common.from")} required /><TextField name="ends_on" type="date" label={t("common.to")} required /></div>
                  <CheckField name="is_current" label={t("acad.makeCurrent")} />
                </ActionDialog>
              )}
            </div>
          )}
          {d.years.length === 0 ? <div className="panel"><EmptyState title={t("acad.noYears")} description={t("acad.noYearsHint")} /></div> : d.years.map((y) => (
            <Section key={y.id} title={y.name} description={`${formatDate(y.starts_on, df, ctx.lang)} – ${formatDate(y.ends_on, df, ctx.lang)}`}
              actions={y.is_current ? <span className="badge badge-success">{t("acad.current")}</span> : manage ? (
                <ActionForm action={setCurrentYearAction}><input type="hidden" name="id" value={y.id} /><SubmitButton variant="secondary">{t("acad.makeCurrent")}</SubmitButton></ActionForm>) : undefined}>
              {d.terms.filter((x) => x.academic_year_id === y.id).length === 0 ? <p className="px-5 py-4 text-[13.5px] text-muted">{t("acad.noTerms")}</p> : (
                <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("acad.term")}</th><th>{t("common.from")}</th><th>{t("common.to")}</th><th>{t("common.status")}</th></tr></thead>
                  <tbody>{d.terms.filter((x) => x.academic_year_id === y.id).map((x) => (
                    <tr key={x.id}><td data-label={t("acad.term")} className="font-medium">{x.name}</td><td data-label={t("common.from")} className="num text-[13px]">{formatDate(x.starts_on, df, ctx.lang)}</td><td data-label={t("common.to")} className="num text-[13px]">{formatDate(x.ends_on, df, ctx.lang)}</td>
                      <td data-label={t("common.status")}>{x.is_current ? <StatusBadge status="active" t={t} /> : manage && y.is_current ? (
                        <ActionForm action={setCurrentTermAction}><input type="hidden" name="id" value={x.id} /><SubmitButton variant="secondary">{t("acad.makeCurrent")}</SubmitButton></ActionForm>
                      ) : <span className="text-muted">—</span>}</td></tr>))}
                  </tbody></table></div>)}
            </Section>
          ))}
        </div>
      )}

      {tab === "classes" && (
        <div className="space-y-4">
          {manage && (
            <div className="flex flex-wrap gap-2">
              <ActionDialog action={createClassAction} title={t("acad.addClass")} trigger={plus(t("acad.addClass"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
                <TextField name="name" label={t("common.name")} required placeholder="Standard 1" />
                <SelectField name="level_group" label={t("acad.levelGroup")} required placeholder={t("common.select")} options={[{ value: "primary", label: t("onb.type.primary") }, { value: "secondary", label: t("onb.type.secondary") }]} />
                <TextField name="level_order" type="number" min={1} max={20} label={t("acad.levelOrder")} hint={t("acad.levelOrderHint")} required defaultValue={1} />
              </ActionDialog>
              {d.classes.length > 0 && (
                <ActionDialog action={createStreamAction} title={t("acad.addStream")} trigger={plus(t("acad.addStream"))} submitLabel={t("common.save")}>
                  <SelectField name="class_id" label={t("stu.class")} required placeholder={t("common.select")} options={d.classes.map((c) => ({ value: c.id, label: c.name }))} />
                  <TextField name="name" label={t("common.name")} required placeholder="A" />
                  <TextField name="capacity" type="number" min={1} max={500} label={t("acad.capacity")} />
                </ActionDialog>)}
            </div>)}
          <Section>
            {d.classes.length === 0 ? <EmptyState title={t("acad.noClasses")} description={t("acad.noClassesHint")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("stu.class")}</th><th>{t("acad.levelGroup")}</th><th>{t("acad.streams")}</th><th className="right">{t("dash.students")}</th><th className="right">{t("acad.tab.subjects")}</th></tr></thead>
                <tbody>{d.classes.map((c) => (
                  <tr key={c.id}><td data-label={t("stu.class")} className="font-medium">{c.name}</td><td data-label={t("acad.levelGroup")}>{t(c.level_group === "primary" ? "onb.type.primary" : "onb.type.secondary")}</td>
                    <td data-label={t("acad.streams")}><span className="flex flex-wrap justify-end gap-1.5 sm:justify-start">{d.streams.filter((s) => s.class_id === c.id).map((s) => <span key={s.id} className="badge badge-neutral">{s.name}</span>)}{c.stream_count === 0 && <span className="text-muted">—</span>}</span></td>
                    <td data-label={t("dash.students")} className="right num">{c.student_count}</td><td data-label={t("acad.tab.subjects")} className="right num">{c.subject_count}</td></tr>))}
                </tbody></table></div>)}
          </Section>
        </div>
      )}

      {tab === "subjects" && (
        <div className="space-y-4">
          {manage && (
            <div className="flex flex-wrap gap-2">
              <ActionDialog action={createSubjectAction} title={t("acad.addSubject")} trigger={plus(t("acad.addSubject"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
                <TextField name="name" label={t("common.name")} required placeholder="Mathematics" /><TextField name="code" label={t("acad.code")} maxLength={20} />
              </ActionDialog>
              {d.classes.length > 0 && d.subjects.length > 0 && (
                <ActionDialog action={attachSubjectAction} title={t("acad.attachSubject")} trigger={t("acad.attachSubject")} submitLabel={t("common.save")}>
                  <SelectField name="class_id" label={t("stu.class")} required placeholder={t("common.select")} options={d.classes.map((c) => ({ value: c.id, label: c.name }))} />
                  <SelectField name="subject_id" label={t("acad.subject")} required placeholder={t("common.select")} options={d.subjects.map((s) => ({ value: s.id, label: s.name }))} />
                </ActionDialog>)}
            </div>)}
          <Section>
            {d.subjects.length === 0 ? <EmptyState title={t("acad.noSubjects")} description={t("acad.noSubjectsHint")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("acad.subject")}</th><th>{t("acad.code")}</th><th className="right">{t("acad.classesUsing")}</th></tr></thead>
                <tbody>{d.subjects.map((s) => <tr key={s.id}><td data-label={t("acad.subject")} className="font-medium">{s.name}</td><td data-label={t("acad.code")} className="num text-[13px]">{s.code ?? "—"}</td><td data-label={t("acad.classesUsing")} className="right num">{s.class_count}</td></tr>)}</tbody></table></div>)}
          </Section>
        </div>
      )}

      {tab === "teachers" && (
        <div className="space-y-4">
          {manage && d.classes.length > 0 && (
            <ActionDialog action={assignTeacherAction} title={t("acad.assignTeacher")} description={d.teachers.length === 0 ? t("acad.noTeachersHint") : undefined} trigger={plus(t("acad.assignTeacher"))} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
              <SelectField name="membership_id" label={t("acad.teacher")} required placeholder={t("common.select")} options={d.teachers.map((x) => ({ value: x.id, label: x.name }))} />
              <SelectField name="class_id" label={t("stu.class")} required placeholder={t("common.select")} options={d.classes.map((c) => ({ value: c.id, label: c.name }))} />
              <SelectField name="stream_id" label={t("stu.stream")} placeholder={t("att.wholeClass")} options={d.streams.map((s) => ({ value: s.id, label: `${d.classes.find((c) => c.id === s.class_id)?.name} – ${s.name}` }))} hint={t("acad.streamMustMatch")} />
              <SelectField name="subject_id" label={t("acad.subject")} placeholder={t("acad.noSubject")} options={d.subjects.map((s) => ({ value: s.id, label: s.name }))} />
              <CheckField name="is_class_teacher" label={t("dash.classTeacher")} />
            </ActionDialog>)}
          <Section title={t("acad.assignments")} description={t("acad.currentYearOnly")}>
            {d.assignments.length === 0 ? <EmptyState title={t("acad.noAssignments")} description={t("acad.noAssignmentsHint")} /> : (
              <div className="overflow-x-auto"><table className="data-table stack"><thead><tr><th>{t("acad.teacher")}</th><th>{t("stu.class")}</th><th>{t("acad.subject")}</th><th>{t("common.role")}</th></tr></thead>
                <tbody>{d.assignments.map((a) => (
                  <tr key={a.id}><td data-label={t("acad.teacher")} className="font-medium">{a.teacher ?? "—"}</td><td data-label={t("stu.class")}>{a.class_name}{a.stream_name ? ` ${a.stream_name}` : ""}</td><td data-label={t("acad.subject")}>{a.subject_name ?? "—"}</td>
                    <td data-label={t("common.role")}>{a.is_class_teacher ? <span className="badge badge-info">{t("dash.classTeacher")}</span> : "—"}</td></tr>))}
                </tbody></table></div>)}
          </Section>
        </div>
      )}
    </>
  );
}

