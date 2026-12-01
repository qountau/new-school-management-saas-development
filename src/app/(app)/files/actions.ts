"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { ActionState } from "@/lib/action-types";
import { failed, parseForm, safe } from "@/lib/actions";
import { requireSchool } from "@/lib/context";
import { confirmUpload, deleteFile, prepareUpload } from "@/dal/files";
import { uuid } from "@/lib/validation";

export type UploadStep =
  | { ok: true; token: string; url: string; headers: Record<string, string> }
  | { ok: true; fileId: string }
  | { ok: false; code: "type" | "size" | "storage" | "forbidden" | "expired" | "failed" };

function toCode(e: unknown): Extract<UploadStep, { ok: false }>["code"] {
  unstable_rethrow(e);
  const err = e as { code?: string; message?: string };
  if (err.message === "File storage is not configured") return "storage";
  if (err.message === "Unsupported file type") return "type";
  if (/^File must be/.test(err.message ?? "")) return "size";
  if (err.code === "42501") return "forbidden";
  if (/expired|did not finish|did not match/.test(err.message ?? "")) return "expired";
  console.error("[files] upload step failed", err.code ?? "no-code");
  return "failed";
}

const prepareSchema = z.object({
  student_id: z.string().optional(), doc_type: z.string().max(40), file_name: z.string().min(1).max(255),
  mime: z.string().max(100), size: z.number().int().min(1), sha256: z.string().length(64),
});

/** Step 1: validate and hand the browser a one-time URL for private storage. */
export async function prepareUploadAction(input: unknown): Promise<UploadStep> {
  try {
    const ctx = await requireSchool("documents.manage");
    const p = prepareSchema.safeParse(input);
    if (!p.success) return { ok: false, code: "failed" };
    const sid = p.data.student_id && p.data.student_id.length > 0 ? p.data.student_id : null;
    const r = await prepareUpload(ctx, { studentId: sid, docType: p.data.doc_type, name: p.data.file_name, mime: p.data.mime, size: p.data.size, sha256: p.data.sha256 });
    return { ok: true, ...r };
  } catch (e) { return { ok: false, code: toCode(e) }; }
}

/** Step 2: confirm the file arrived intact, then record it. */
export async function confirmUploadAction(token: unknown): Promise<UploadStep> {
  try {
    const ctx = await requireSchool("documents.manage");
    if (typeof token !== "string" || token.length > 4000) return { ok: false, code: "failed" };
    const fileId = await confirmUpload(ctx, token);
    revalidatePath("/files");
    return { ok: true, fileId };
  } catch (e) { return { ok: false, code: toCode(e) }; }
}

export async function deleteFileAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return safe(async () => {
    const ctx = await requireSchool("documents.manage");
    const p = parseForm(z.object({ id: uuid }), fd);
    if (!p.ok) return p.state;
    const ok = await deleteFile(ctx, p.data.id);
    if (!ok) return failed("err.forbidden");
    revalidatePath("/files");
    return { ok: true, messageKey: "msg.saved", ts: Date.now() };
  });
}
