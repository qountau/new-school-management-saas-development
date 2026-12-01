import type { ReactNode } from "react";

export type Point = { label: string; value: number; display?: string };

/** Vertical bar chart (CSS). Bars are keyboard/screen-reader readable through a hidden data list. */
export function BarChart({ data, unit, height = 160, ariaLabel }: { data: Point[]; unit?: string; height?: number; ariaLabel: string }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  return (
    <figure aria-label={ariaLabel} className="px-5 pb-4 pt-5">
      <div className="flex items-end gap-2" style={{ height }} role="img" aria-label={ariaLabel}>
        {data.map((d, i) => (
          <div key={d.label} className="group flex h-full min-w-0 flex-1 flex-col justify-end" title={`${d.label}: ${d.display ?? d.value}${unit ? ` ${unit}` : ""}`}>
            <span className="num mb-1 truncate text-center text-[11px] text-muted opacity-0 transition-opacity duration-150 group-hover:opacity-100">{d.display ?? d.value}</span>
            <div className="bar w-full rounded-t-[4px] bg-brand/85 transition-colors duration-150 group-hover:bg-brand" style={{ height: `${Math.max(d.value > 0 ? 3 : 0, (d.value / max) * 100)}%`, ["--i" as string]: i }} />
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-2 border-t border-line pt-2">
        {data.map((d) => (
          <span key={d.label} className="min-w-0 flex-1 truncate text-center text-[11.5px] text-muted">{d.label}</span>
        ))}
      </div>
      <ul className="sr-only">{data.map((d) => <li key={d.label}>{d.label}: {d.display ?? d.value}</li>)}</ul>
    </figure>
  );
}

/** Line chart for a percentage-like series (0..max). */
export function TrendChart({ data, max = 100, unit = "%", ariaLabel, height = 150 }: { data: Point[]; max?: number; unit?: string; ariaLabel: string; height?: number }) {
  const W = 600, H = height, P = 14;
  const n = data.length;
  const x = (i: number) => (n <= 1 ? W / 2 : P + (i * (W - P * 2)) / (n - 1));
  const y = (v: number) => H - P - (Math.min(v, max) / max) * (H - P * 2);
  const path = data.map((d, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(d.value).toFixed(1)}`).join(" ");
  const len = Math.ceil(data.reduce((s, _d, i) => (i === 0 ? 0 : s + Math.hypot(x(i) - x(i - 1), y(data[i]!.value) - y(data[i - 1]!.value))), 0)) + 4;
  return (
    <figure className="px-5 pb-4 pt-5">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={ariaLabel} preserveAspectRatio="none" style={{ height }}>
        {[0, 0.5, 1].map((g) => <line key={g} x1={P} x2={W - P} y1={y(max * g)} y2={y(max * g)} stroke="var(--color-line)" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
        <path d={path} fill="none" stroke="var(--color-brand)" strokeWidth="2.25" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" className="line-draw" style={{ ["--len" as string]: len }} />
        {data.map((d, i) => (
          <circle key={d.label} cx={x(i)} cy={y(d.value)} r="3.5" fill="var(--color-surface)" stroke="var(--color-brand)" strokeWidth="2" vectorEffect="non-scaling-stroke">
            <title>{`${d.label}: ${d.display ?? d.value}${unit}`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-1 flex justify-between text-[11.5px] text-muted">
        <span>{data[0]?.label}</span>
        <span>{data[data.length - 1]?.label}</span>
      </div>
      <ul className="sr-only">{data.map((d) => <li key={d.label}>{d.label}: {d.display ?? d.value}{unit}</li>)}</ul>
    </figure>
  );
}

export function ProgressBar({ value, label, right }: { value: number; label: string; right?: ReactNode }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between text-[13px]">
        <span className="font-medium">{label}</span>
        <span className="num text-muted">{right ?? `${Math.round(pct)}%`}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-[#e9eee9]" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className="hbar h-full rounded-full bg-brand" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

