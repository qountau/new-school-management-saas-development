"use client";

import { useState } from "react";
import { SelectField } from "@/components/ui/Form";

/** Class select that narrows the stream list to the chosen class. Server re-validates both ids. */
export function StreamSelect({
  classes, streams, classLabel, streamLabel, placeholder, none,
}: {
  classes: { id: string; name: string }[]; streams: { id: string; class_id: string; name: string }[];
  classLabel: string; streamLabel: string; placeholder: string; none: string;
}) {
  const [cls, setCls] = useState("");
  const options = streams.filter((s) => s.class_id === cls).map((s) => ({ value: s.id, label: s.name }));
  return (
    <>
      <div onChange={(e) => { const el = e.target; if (el instanceof HTMLSelectElement && el.name === "class_id") setCls(el.value); }}>
        <SelectField name="class_id" label={classLabel} placeholder={placeholder} options={classes.map((c) => ({ value: c.id, label: c.name }))} />
      </div>
      <SelectField key={cls} name="stream_id" label={streamLabel} placeholder={none} options={options} />
    </>
  );
}

