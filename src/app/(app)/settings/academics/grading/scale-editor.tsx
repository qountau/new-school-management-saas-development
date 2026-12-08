"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { ActionForm, SubmitButton } from "@/components/ui/Form";
import type { FormAction } from "@/lib/action-types";
import { useT } from "@/lib/i18n/client";
import { gradeForPercentage, validateScale, type GradeBand } from "@/lib/grading";

type Row = { key: number; name: string; min: string; max: string; description: string };

/**
 * The band editor.
 *
 * The form is still a plain HTML form — `ActionForm` posts flat `band_1_name` style
 * fields to a server action, so it works before hydration and the server re-validates
 * everything. What this component adds is the arithmetic the user needs while typing:
 * a live preview of which percentage earns which grade, and overlap warnings naming
 * the two bands that collide, computed with the same `validateScale` the action uses.
 */
export function ScaleEditor({ action, bands }: { action: FormAction; bands: GradeBand[] }) {
  const t = useT();
  const [rows, setRows] = useState<Row[]>(() =>
    bands.length > 0
      ? bands.map((b, i) => ({ key: i, name: b.name, min: String(b.min), max: String(b.max), description: b.description ?? "" }))
      : [{ key: 0, name: "", min: "", max: "", description: "" }]);
  const [nextKey, setNextKey] = useState(rows.length);

  const parsed: GradeBand[] = rows
    .filter((r) => r.name.trim() !== "" && r.min !== "" && r.max !== "")
    .map((r) => ({ name: r.name.trim(), min: Number(r.min), max: Number(r.max), description: r.description }))
    .filter((b) => Number.isFinite(b.min) && Number.isFinite(b.max));

  // Only complain about overlap once the user has typed something worth complaining
  // about: an empty new row should not paint the form red.
  const problems = parsed.length >= 2 ? validateScale(parsed, { requireCoverage: false }) : [];

  const add = () => {
    setRows((r) => [...r, { key: nextKey, name: "", min: "", max: "", description: "" }]);
    setNextKey((k) => k + 1);
  };
  const remove = (key: number) => setRows((r) => (r.length === 1 ? r : r.filter((x) => x.key !== key)));
  const patch = (key: number, field: keyof Row, value: string) =>
    setRows((r) => r.map((x) => (x.key === key ? { ...x, [field]: value } : x)));

  return (
    <ActionForm action={action} className="space-y-5">
      {/* band_count is what the action reads to know how many rows to parse. Derived
          from the rendered rows, so a crafted post cannot introduce extra bands. */}
      <input type="hidden" name="band_count" value={rows.length} />

      <div className="overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th>{t("gs.band")}</th>
              <th className="right">{t("gs.min")}</th>
              <th className="right">{t("gs.max")}</th>
              <th>{t("gs.description")}</th>
              <th className="right"><span className="sr-only">{t("common.actions")}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => {
              const n = i + 1;
              return (
                <tr key={row.key}>
                  <td data-label={t("gs.band")}>
                    <input
                      name={`band_name_${n}`} value={row.name} maxLength={20} required
                      onChange={(e) => patch(row.key, "name", e.target.value)} className="input" aria-label={t("gs.band")}
                    />
                  </td>
                  <td data-label={t("gs.min")} className="right">
                    <input
                      name={`band_min_${n}`} value={row.min} inputMode="decimal" required type="number" min={0} max={100} step="0.01"
                      onChange={(e) => patch(row.key, "min", e.target.value)} className="input num" aria-label={`${t("gs.min")} ${row.name || n}`}
                    />
                  </td>
                  <td data-label={t("gs.max")} className="right">
                    <input
                      name={`band_max_${n}`} value={row.max} inputMode="decimal" required type="number" min={0} max={100} step="0.01"
                      onChange={(e) => patch(row.key, "max", e.target.value)} className="input num" aria-label={`${t("gs.max")} ${row.name || n}`}
                    />
                  </td>
                  <td data-label={t("gs.description")}>
                    <input
                      name={`band_desc_${n}`} value={row.description} maxLength={200}
                      onChange={(e) => patch(row.key, "description", e.target.value)} className="input" aria-label={`${t("gs.description")} ${row.name || n}`}
                    />
                  </td>
                  <td data-label="" className="right">
                    <button
                      type="button" onClick={() => remove(row.key)} disabled={rows.length === 1}
                      className="btn btn-ghost btn-icon text-muted" aria-label={`${t("gs.removeBand")} ${row.name || n}`}
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={add} className="btn btn-secondary">
          <Plus className="size-4" aria-hidden /> {t("gs.addBand")}
        </button>
        <SubmitButton>{t("gs.save")}</SubmitButton>
      </div>

      {problems.length > 0 && (
        <ul role="alert" className="space-y-1 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-[13px] text-danger">
          {problems.map((p, i) => (
            <li key={i}>
              {p.kind === "overlap" && `${p.a} / ${p.b}: ${t("gs.rules")}`}
              {p.kind === "duplicate-name" && `${p.name}: ${t("err.duplicate")}`}
              {p.kind === "bounds" && `${p.name}: 0 - 100`}
              {p.kind === "gap" && t("gs.incomplete")}
            </li>
          ))}
        </ul>
      )}

      <Preview bands={parsed} />
    </ActionForm>
  );
}

/**
 * "A 80-100, B 70-79" renders as comfortable rows but grades a 79.5% as B only because
 * the lookup is by lower bound. The preview makes that visible with the exact figures a
 * scale is most often misread on, so the person setting the scale sees the behaviour
 * rather than reading about it.
 */
function Preview({ bands }: { bands: GradeBand[] }) {
  const t = useT();
  const [value, setValue] = useState("79.5");
  const pct = Number(value);
  const valid = Number.isFinite(pct) && pct >= 0 && pct <= 100;
  const grade = valid ? gradeForPercentage(bands, pct) : null;
  return (
    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-canvas px-4 py-3">
      <div>
        <label htmlFor="gs-preview" className="label">{t("gs.preview")}</label>
        <input
          id="gs-preview" value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" type="number"
          min={0} max={100} step="0.01" className="input num w-32"
        />
      </div>
      <p className="pb-2 text-[13.5px]" aria-live="polite">
        {valid ? (
          grade ? <><span className="text-muted">{pct}% →</span> <strong className="text-[16px]">{grade}</strong></>
            : <span className="text-muted">{pct}% → —</span>
        ) : <span className="text-muted">{t("gs.previewHint")}</span>}
      </p>
    </div>
  );
}
