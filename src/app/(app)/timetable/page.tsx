import Link from "next/link";
import { Plus } from "lucide-react";
import { ActionDialog } from "@/components/ui/dialog";
import { SelectField, TextField } from "@/components/ui/Form";
import { EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { timetableOverview, WEEKDAYS } from "@/dal/timetable";
import { can, getT, requireSchool } from "@/lib/context";
import { removeSlot, saveSlotAction } from "./actions";
import type { Key } from "@/lib/i18n";

export default async function TimetablePage({ searchParams }: { searchParams: Promise<{ class?: string }> }) {
  const ctx = await requireSchool("academics.view");
  const t = await getT();
  const sp = await searchParams;
  const classId = sp.class ?? null;
  const { classes, active, streams, slots, subjects, teachers } = await timetableOverview(ctx, classId);
  const manage = can(ctx, "academics.manage");
  const maxPeriod = Math.max(4, ...slots.map((s) => s.period));
  const byCell = new Map<string, typeof slots>();
  for (const s of slots) {
    const key = `${s.weekday}-${s.period}`;
    byCell.set(key, [...(byCell.get(key) ?? []), s]);
  }

  return (
    <>
      <PageHeader title={t("tt.title")} description={t("tt.subtitle")} />
      {classes.length === 0 ? (
        <div className="panel"><EmptyState title={t("acad.noClasses")} description={t("acad.noClassesHint")} /></div>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            {classes.map((c) => (
              <Link key={c.id} href={`/timetable?class=${c.id}`} className={`btn btn-sm ${c.id === active ? "btn-secondary" : "btn-ghost"}`}>{c.name}</Link>
            ))}
          </div>
          <Section title={t("tt.week")} description={t("tt.weekHint")}
            actions={manage && (
              <ActionDialog action={saveSlotAction} title={t("tt.addSlot")} trigger={<><Plus className="size-4" aria-hidden />{t("tt.addSlot")}</>} submitLabel={t("common.save")} triggerClassName="btn btn-primary btn-sm">
                <SelectField name="class_id" label={t("stu.class")} required defaultValue={active ?? undefined} options={classes.map((c) => ({ value: c.id, label: c.name }))} />
                <SelectField name="stream_id" label={t("stu.stream")} placeholder={t("att.wholeClass")} options={streams.map((s) => ({ value: s.id, label: s.name }))} />
                <div className="grid gap-4 sm:grid-cols-2">
                  <SelectField name="weekday" label={t("tt.day")} required options={WEEKDAYS.map((d) => ({ value: String(d), label: t(`tt.day.${d}` as Key) }))} />
                  <TextField name="period" type="number" min={1} max={12} label={t("tt.period")} required />
                </div>
                <SelectField name="subject_id" label={t("acad.subject")} placeholder={t("acad.noSubject")} options={subjects.map((s) => ({ value: s.id, label: s.name }))} />
                <SelectField name="membership_id" label={t("acad.teacher")} placeholder={t("common.none")} options={teachers.map((x) => ({ value: x.id, label: x.name }))} />
                <TextField name="room" label={t("tt.room")} maxLength={40} />
                <div className="grid gap-4 sm:grid-cols-2">
                  <TextField name="starts_at" type="time" label={t("common.from")} required placeholder="08:00" />
                  <TextField name="ends_at" type="time" label={t("common.to")} required placeholder="08:40" />
                </div>
              </ActionDialog>
            )}>
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead><tr>
                  <th aria-hidden className="w-16" />
                  {WEEKDAYS.map((d) => <th key={d} scope="col">{t(`tt.day.${d}` as Key)}</th>)}
                </tr></thead>
                <tbody>
                  {Array.from({ length: maxPeriod }, (_, i) => i + 1).map((period) => (
                    <tr key={period}>
                      <th scope="row" className="num text-muted">{period}</th>
                      {WEEKDAYS.map((d) => {
                        const cell = byCell.get(`${d}-${period}`) ?? [];
                        return (
                          <td key={d} className={cell.length === 0 ? "text-line" : ""}>
                            {cell.length === 0 ? "—" : cell.map((s) => (
                              <span key={s.id} className="mb-1 flex items-center justify-between gap-2">
                                <span className="min-w-0">
                                  <span className="block truncate text-[13px] font-medium">{s.subject_name ?? t("tt.activity")}</span>
                                  <span className="block truncate text-[11.5px] text-muted">{s.teacher ?? s.room ?? ""}{s.stream_name ? ` · ${s.stream_name}` : ""}</span>
                                </span>
                                {manage && (
                                  <form action={removeSlot}>
                                    <input type="hidden" name="id" value={s.id} />
                                    <button type="submit" className="text-[15px] leading-none text-muted hover:text-danger" aria-label={t("common.cancel")}>×</button>
                                  </form>
                                )}
                              </span>
                            ))}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
        </>
      )}
    </>
  );
}

