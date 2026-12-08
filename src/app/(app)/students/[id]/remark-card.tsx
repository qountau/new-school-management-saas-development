"use client";

import { useState } from "react";
import { ActionForm, SubmitButton, TextAreaField } from "@/components/ui/Form";
import type { FormAction } from "@/lib/action-types";
import { useT } from "@/lib/i18n/client";

/**
 * The remark box on the student profile.
 *
 * Shown only when the server has already established that this caller may write a
 * remark for THIS pupil (`canWriteRemark` asks the same predicate the RLS policy
 * asks), so the client never decides access — it only decides whether to render a
 * textarea or the existing text.
 *
 * The text is the family's to read on the report card, and every edit is recorded by
 * the audit trigger, so the character count is shown: 1000 is the column's limit and a
 * silent truncation would change what a teacher is recorded as having said.
 */
export function RemarkCard({
  action, studentId, academicYearId, termId, termName, yearName, initial, author, canWrite,
}: {
  action: FormAction;
  studentId: string;
  academicYearId: string;
  termId: string;
  termName: string;
  yearName: string;
  initial: string;
  author: string | null;
  canWrite: boolean;
}) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const [editing, setEditing] = useState(initial.trim() === "");
  const remaining = 1000 - value.length;

  return (
    <div className="panel p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-medium">{t("rm.title")}</h2>
        <p className="text-[12.5px] text-muted">{t("rm.subtitle", { term: termName, year: yearName })}</p>
      </div>

      {!canWrite && (
        <p className="mt-3 text-[13px] text-muted">{initial ? t("rm.readOnly") : t("rm.staffOnly")}</p>
      )}

      {canWrite && editing ? (
        <ActionForm action={action} className="mt-4 space-y-3" onSuccess={() => setEditing(false)}>
          <input type="hidden" name="student_id" value={studentId} />
          <input type="hidden" name="academic_year_id" value={academicYearId} />
          <input type="hidden" name="term_id" value={termId} />
          <div onChange={(e) => setValue((e.target as HTMLElement & { value?: string }).value ?? "")}>
            <TextAreaField
              name="remark"
              label={t("rm.remark")}
              required
              maxLength={1000}
              defaultValue={initial}
              hint={t("rm.remarkHint")}
            />
          </div>
          <div className="flex items-center gap-3">
            <SubmitButton>{t("rm.save")}</SubmitButton>
            {initial.trim() !== "" && (
              <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>{t("common.cancel")}</button>
            )}
            <span className="text-[12px] text-muted num" aria-live="polite">{remaining}</span>
          </div>
          {/* The count is advisory; the field's maxLength and the schema are the enforcement. */}
        </ActionForm>
      ) : initial.trim() !== "" ? (
        <div className="mt-3">
          <blockquote className="rounded-lg border border-line bg-canvas px-4 py-3 text-[14px] leading-relaxed">{initial}</blockquote>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12.5px] text-muted">{author ? t("rm.lastEdit", { who: author }) : ""}</p>
            {canWrite && (
              <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>{t("rm.edit")}</button>
            )}
          </div>
        </div>
      ) : canWrite ? (
        <div className="mt-3">
          <p className="text-[13px] text-muted">{t("rm.none")}</p>
          <button type="button" className="btn btn-secondary mt-2" onClick={() => setEditing(true)}>{t("rm.write")}</button>
        </div>
      ) : null}
    </div>
  );
}
