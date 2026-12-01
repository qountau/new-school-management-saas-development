/** RFC 4180 CSV with spreadsheet-formula-injection protection. */
export function toCsv(headers: string[], data: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined): string => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\ufeff" + [headers, ...data].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

