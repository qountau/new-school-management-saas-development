"use client";

import { ActionDialog } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/Form";
import { enrollStudentAction } from "@/app/(app)/students/[id]/actions";

export function EnrollDialog({
  studentId,
  years,
  classes,
}: {
  studentId: string;
  years: { id: string; name: string }[];
  classes: { id: string; name: string }[];
}) {
  return (
    <ActionDialog
      action={enrollStudentAction}
      title="Enroll Student"
      description="Select the academic year and class to enroll this student."
      trigger="Enroll"
      submitLabel="Enroll"
      triggerClassName="btn btn-primary"
    >
      <input type="hidden" name="student_id" value={studentId} />
      
      <SelectField 
        name="academic_year_id" 
        label="Academic Year" 
        required 
        options={years.map((y) => ({ value: y.id, label: y.name }))} 
      />
      
      <SelectField 
        name="class_id" 
        label="Class" 
        required 
        options={classes.map((c) => ({ value: c.id, label: c.name }))} 
      />
    </ActionDialog>
  );
}