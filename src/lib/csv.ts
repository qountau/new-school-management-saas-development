/**
 * RFC 4180 CSV with spreadsheet-formula-injection protection.
 *
 * MEASURED gap (Section 4): the prefix test looked only at the FIRST character, so a
 * leading zero-width or invisible character (U+200B, U+200C, U+200D, U+2060, U+FEFF, NBSP,
 * U+3000 …) or a leading space put the "=" past the check, while Excel and Sheets ignore
 * those characters and still evaluate the formula. `"\u200B=1+1"` was written out as a live
 * formula; a tab-led cell was not quoted either.
 *
 * The check now skips leading invisible whitespace and asks whether the first VISIBLE
 * character is one of = + - @ tab or CR. A real number keeps its unquoted form, so negative
 * amounts in a finance export still sum instead of silently becoming text.
 */
const INVISIBLE_LEADING =
  /^[\u0009\u000A\u000D\u0020\u00A0\u1680\u2000-\u200F\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]+/;

export function toCsv(headers: string[], data: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined): string => {
    let s = v === null || v === undefined ? "" : String(v);
    const visible = s.replace(INVISIBLE_LEADING, "");
    const formulaLeading = /^[=+\-@]/.test(visible);
    // Tab and CR are themselves formula-leading in Excel.
    const controlLeading = /^[\t\r]/.test(s);
    if ((formulaLeading || controlLeading) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\ufeff" + [headers, ...data].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
