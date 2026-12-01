"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Plus } from "lucide-react";
import { confirmUploadAction, prepareUploadAction } from "@/app/(app)/files/actions";
import { useT } from "@/components/providers";

const ACCEPT = ["application/pdf", "image/jpeg", "image/png"];
const MAX = 10 * 1024 * 1024;

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** PUT with progress. Resolves false on any network or storage error (the caller shows one friendly message). */
function put(url: string, headers: Record<string, string>, file: File, onProgress: (pct: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    x.onload = () => resolve(x.status >= 200 && x.status < 300);
    x.onerror = () => resolve(false);
    x.ontimeout = () => resolve(false);
    x.send(file);
  });
}

type Props = { students: { id: string; label: string }[]; docTypes: { value: string; label: string }[]; defaultStudentId?: string };

export function UploadDialog({ students, docTypes, defaultStudentId }: Props) {
  const { t } = useT();
  const router = useRouter();
  const dlg = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState<"" | "prepare" | "upload" | "verify">("");
  const [pct, setPct] = useState(0);
  const [error, setError] = useState("");

  const reasons: Record<string, string> = { type: t("files.badType"), size: t("files.tooLarge"), storage: t("files.storageOff"), forbidden: t("err.forbidden"), expired: t("files.expired"), failed: t("files.uploadFailed") };

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    const form = e.currentTarget;
    const fd = new FormData(form);
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) return setError(t("files.noFile"));
    if (!ACCEPT.includes(file.type)) return setError(t("files.badType"));
    if (file.size > MAX) return setError(t("files.tooLarge"));
    try {
      setBusy("prepare");
      const sha256 = await sha256Hex(file);
      const prep = await prepareUploadAction({ student_id: String(fd.get("student_id") ?? ""), doc_type: String(fd.get("doc_type") ?? ""), file_name: file.name, mime: file.type, size: file.size, sha256 });
      if (!prep.ok) return setError(reasons[prep.code] ?? reasons.failed);
      if (!("token" in prep)) return setError(reasons.failed);
      setBusy("upload"); setPct(0);
      if (!(await put(prep.url, prep.headers, file, setPct))) return setError(reasons.failed);
      setBusy("verify");
      const done = await confirmUploadAction(prep.token);
      if (!done.ok) return setError(reasons[done.code] ?? reasons.failed);
      form.reset();
      dlg.current?.close();
      router.refresh();
    } catch {
      setError(reasons.failed);
    } finally {
      setBusy("");
    }
  }

  return (
    <>
      <button type="button" className="btn btn-primary btn-sm" onClick={() => dlg.current?.showModal()}><Plus className="size-4" aria-hidden />{t("files.upload")}</button>
      <dialog ref={dlg} className="w-[min(30rem,calc(100vw-2rem))] rounded-[14px] border border-line bg-surface p-0 shadow-xl backdrop:bg-black/40" onClose={() => { setError(""); setBusy(""); }}>
        <form onSubmit={submit} className="space-y-4 p-5">
          <h3 className="text-[17px] font-semibold">{t("files.upload")}</h3>
          <div>
            <label htmlFor="up-student" className="label">{t("nav.students")}</label>
            <select id="up-student" name="student_id" defaultValue={defaultStudentId ?? ""} className="input">
              <option value="">{t("files.schoolFile")}</option>
              {students.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="up-type" className="label">{t("files.docType")} <span className="text-danger" aria-hidden>*</span></label>
            <select id="up-type" name="doc_type" required defaultValue="" className="input">
              <option value="" disabled>{t("common.select")}</option>
              {docTypes.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="up-file" className="label">{t("files.file")} <span className="text-danger" aria-hidden>*</span></label>
            <input id="up-file" name="file" type="file" required accept={ACCEPT.join(",")} className="input py-2" />
            <p className="hint">{t("files.fileHint")}</p>
          </div>
          {busy && (
            <div role="status" aria-live="polite" className="text-[13px] text-muted">
              {busy === "prepare" && t("files.preparing")}
              {busy === "upload" && t("files.uploading", { pct })}
              {busy === "verify" && t("files.verifying")}
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-sage"><div className="h-full bg-brand transition-all" style={{ width: `${busy === "upload" ? pct : busy === "verify" ? 100 : 5}%` }} /></div>
            </div>
          )}
          {error && <p role="alert" className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => dlg.current?.close()} disabled={busy !== ""}>{t("common.cancel")}</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== ""} aria-busy={busy !== ""}>{busy !== "" && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t("files.upload")}</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
