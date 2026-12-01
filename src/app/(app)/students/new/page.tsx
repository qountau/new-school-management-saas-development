import Link from "next/link";
import { ActionForm, FormSection, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/ui/Form";
import { PageHeader } from "@/components/ui/Blocks";
import { studentFormOptions } from "@/dal/students";
import { getT, requireSchool } from "@/lib/context";
import { createStudentAction } from "../actions";
import { StreamSelect } from "./StreamSelect";

export default async function NewStudentPage() {
  const ctx = await requireSchool("students.create");
  const t = await getT();
  const { classes, streams, year } = await studentFormOptions(ctx);
  return (
    <>
      <PageHeader title={t("stu.add")} description={t("stu.addHint")} />
      <ActionForm action={createStudentAction} className="panel p-6 sm:p-8">
        <FormSection title={t("stu.sectionPersonal")} description={t("stu.sectionPersonalHint")}>
          <TextField name="first_name" label={t("stu.firstName")} required maxLength={80} autoComplete="off" />
          <TextField name="middle_name" label={t("stu.middleName")} maxLength={80} autoComplete="off" />
          <TextField name="last_name" label={t("stu.lastName")} required maxLength={80} autoComplete="off" />
          <SelectField name="gender" label={t("stu.gender")} required placeholder={t("common.select")} options={[{ value: "female", label: t("stu.female") }, { value: "male", label: t("stu.male") }]} />
          <TextField name="date_of_birth" type="date" label={t("stu.dob")} required />
          <TextField name="nationality" label={t("stu.nationality")} defaultValue="Tanzanian" maxLength={60} />
          <div className="sm:col-span-2"><TextField name="address" label={t("stu.address")} maxLength={300} /></div>
          <div className="sm:col-span-2"><TextField name="previous_school" label={t("stu.previousSchool")} maxLength={200} /></div>
        </FormSection>
        <FormSection title={t("stu.sectionClass")} description={year ? t("stu.sectionClassHint", { year: year.name }) : t("stu.noYearHint")}>
          {year && classes.length > 0 ? <StreamSelect classes={classes} streams={streams} classLabel={t("stu.class")} streamLabel={t("stu.stream")} placeholder={t("common.select")} none={t("stu.noStream")} /> : (
            <p className="text-[13.5px] text-muted sm:col-span-2">{year ? t("stu.noClassesHint") : t("stu.noYearHint")} <Link href="/academics" className="font-medium text-brand hover:underline">{t("nav.academics")}</Link></p>
          )}
        </FormSection>
        <FormSection title={t("stu.sectionGuardian")} description={t("stu.sectionGuardianHint")}>
          <TextField name="guardian_name" label={t("stu.guardianName")} maxLength={160} />
          <SelectField name="relationship" label={t("stu.relationship")} defaultValue="guardian" options={["mother", "father", "guardian", "grandparent", "sibling", "other"].map((r) => ({ value: r, label: t(`rel.${r}` as never) }))} />
          <TextField name="guardian_phone" type="tel" label={t("stu.guardianPhone")} hint={t("common.phoneHint")} inputMode="tel" />
          <TextField name="guardian_email" type="email" label={t("stu.guardianEmail")} inputMode="email" />
        </FormSection>
        <div className="flex justify-end gap-2 border-t border-line pt-5">
          <Link href="/students" className="btn btn-secondary">{t("common.cancel")}</Link>
          <SubmitButton>{t("common.save")}</SubmitButton>
        </div>
      </ActionForm>
    </>
  );
}

