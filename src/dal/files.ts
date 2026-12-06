import "server-only";
import { randomUUID } from "node:crypto";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { ALLOWED_MIME, MAX_FILE_BYTES, buildObjectKey, isKeyForSchool, mayReadFile, safeFileName, sha256HexToBase64, signIntent, validateUpload, verifyIntent } from "@/lib/storage/keys";
import { storage, storageConfigured } from "@/lib/storage/r2";
import { need, can } from "./guard";
import { isUuid } from "./guard";

export const DOC_TYPES = ["birth_certificate", "admission_form", "previous_report", "medical", "photo", "certificate", "other"] as const;
export { ALLOWED_MIME, MAX_FILE_BYTES };
export { storageConfigured };

export type FileRow = {
  id: string; file_name: string; doc_type: string | null; mime_type: string; size_bytes: number;
  created_at: Date; student: string | null; uploader: string | null;
};

const fail = (message: string, code = "22023") => Object.assign(new Error(message), { code });

/**
 * The upload-intent MAC key.
 *
 * Section 3 hardening: the intent used to be signed with BETTER_AUTH_SECRET, so the
 * session-signing key and the upload-intent key were one value. That made every
 * rotation a cross-boundary event (rotating sessions silently invalidated in-flight
 * uploads) and meant a leak of either key forged the other boundary's artifacts.
 * A dedicated secret keeps the two independent. There is deliberately NO fallback:
 * a deployment that has not set it cannot sign uploads, and the caller gets an
 * explicit "not configured" 55000 rather than a silently shared key.
 */
const secret = () => {
  const s = process.env.UPLOAD_INTENT_SECRET;
  if (!s || s.length < 32) throw fail("Server is not configured", "55000");
  return s;
};
const INTENT_TTL_SECONDS = 600;

export async function prepareUpload(ctx: SchoolCtx, i: { studentId: string | null; docType: string; name: string; mime: string; size: number; sha256: string }) {
  need(ctx, "documents.manage");
  if (!storageConfigured()) throw fail("File storage is not configured", "55000");
  const bad = validateUpload({ name: i.name, mime: i.mime, size: i.size, sha256: i.sha256 });
  if (bad === "type") throw fail("Unsupported file type");
  if (bad === "size") throw fail(`File must be between 1 byte and ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  if (bad) throw fail("Invalid file");
  if (!(DOC_TYPES as readonly string[]).includes(i.docType)) throw fail("Invalid document type");
  if (i.studentId) {
    if (!isUuid(i.studentId)) throw fail("Invalid student");
    const ok = await withUser(ctx.userId, (db) => one(db, "select 1 as ok from public.students where school_id = $1 and id = $2", [ctx.schoolId, i.studentId]));
    if (!ok) throw fail("Student not found", "P0002");
  }
  const name=safeFileName(i.name);const key=buildObjectKey(ctx.schoolId,name,randomUUID());
  const reservation=await withUser(ctx.userId,(db)=>one<{id:string}>(db,
    "select public.reserve_file_upload($1,$2,$3,$4,$5,$6,$7,$8) as id",
    [ctx.schoolId,key,name,i.mime,i.size,i.sha256,i.studentId,i.docType]));
  if(!reservation?.id) throw fail("Could not reserve upload quota","55000");
  const intent={reservationId:reservation.id,key,schoolId:ctx.schoolId,userId:ctx.userId,studentId:i.studentId,docType:i.docType,name,mime:i.mime,size:i.size,sha256:i.sha256,exp:Math.floor(Date.now()/1000)+INTENT_TTL_SECONDS};
  try{
    const signed=await storage.presignUpload({key,mime:i.mime,size:i.size,sha256:i.sha256,expiresIn:300});
    return{token:signIntent(intent,secret()),url:signed.url,headers:signed.headers};
  }catch(error){
    await withUser(ctx.userId,(db)=>db.query("select public.release_file_upload($1)",[reservation.id])).catch(()=>undefined);
    throw error;
  }
}

export async function confirmUpload(ctx: SchoolCtx, token: string): Promise<string> {
  need(ctx, "documents.manage");

  const intent = verifyIntent(token, secret());

  if (!intent?.reservationId || !isUuid(intent.reservationId) || intent.userId !== ctx.userId || intent.schoolId !== ctx.schoolId || !isKeyForSchool(intent.key, ctx.schoolId)) {
    throw fail("This upload has expired. Please try again.");
  }

  const reservation = await withUser(ctx.userId, (db) =>
    one<{
      object_key: string;
      expected_size: number;
      expected_mime: string;
      expected_sha256: string;
      status: string;
      uploaded_file_id: string | null;
    }>(db,
      "select object_key,expected_size,expected_mime,expected_sha256,status,uploaded_file_id from public.upload_reservations where id=$1",
      [intent.reservationId]
    )
  );

  if (!reservation || reservation.object_key !== intent.key) {
    throw fail("This upload has expired. Please try again.");
  }

  if (reservation.status === "completed" && reservation.uploaded_file_id) return reservation.uploaded_file_id;

  const head = await storage.head(intent.key);

  if (!head) throw fail("The upload did not finish. Please try again.");

  // Integrity of the stored bytes.
  //
  // History, because this was tightened and then deliberately relaxed once:
  //   - before Section 3: `head.checksumSha256 === null || matches` — a provider that
  //     returned nothing was silently trusted, with no record that verification had
  //     been skipped.
  //   - Section 3 H2: a missing digest became a hard failure.
  //   - now: a missing digest is ACCEPTED and LOGGED, because Cloudflare R2 does not
  //     return ChecksumSHA256 on HeadObject (owner-measured, 2026-12-03). A hard
  //     requirement there would have broken every document upload in production.
  //
  // Why accepting it is still sound: the approved SHA-256 is not only checked here.
  // It is part of the presigned PUT (presign.ts -> PutObjectCommand(ChecksumSHA256)),
  // sent as x-amz-checksum-sha256, so the storage provider itself refuses to store
  // bytes that do not hash to the approved digest — and `npm run r2:selftest` asserts
  // exactly that ("upload whose bytes differ from the approved SHA-256 is refused").
  // That check happens BEFORE this function ever looks at the object. What is lost
  // when the header is absent is the second, independent read-back confirmation, not
  // the binding itself.
  //
  // If the provider DOES return a digest it must match: a mismatch is a hard failure
  // and the object is removed.
  const expectedChecksum = sha256HexToBase64(reservation.expected_sha256);
  // Three states, kept distinct so "verified" and "the provider never offered one"
  // cannot be conflated: true, false, or null (not offered).
  const checksumVerified: boolean | null = head.checksumSha256 === null
    ? null
    : head.checksumSha256 === expectedChecksum;

  if (checksumVerified === null) {
    // Accepted, but never silent: this is the branch that used to be an invisible `||`.
    // No key, digest, school or file identifier is logged.
    console.warn("[files] upload confirmed without a provider checksum on HEAD", {
      provider: "r2", reason: "checksum-not-returned-on-head",
    });
  }

  if (head.size !== reservation.expected_size
      || (head.contentType && head.contentType !== reservation.expected_mime)
      || checksumVerified === false) {
    await storage.remove(intent.key).catch(() => undefined);
    await withUser(ctx.userId, (db) => db.query("select public.release_file_upload($1)", [intent.reservationId])).catch(() => undefined);
    throw fail("The uploaded file did not match what was approved. Please try again.");
  }

  const completed = await withUser(ctx.userId, (db) =>
    one<{id:string}>(db, "select public.complete_file_upload($1) as id", [intent.reservationId])
  );

  if (!completed?.id) throw fail("Could not complete upload", "55000");
  return completed.id;
}

/**
 * Can this caller see THIS file?
 *
 * Section 4 (S4-02). The rule was `need(ctx,"documents.view")` alone, which is a
 * permission check, not an ownership check. Two failures measured on a real database:
 *
 *   - the database authorises a guardian to read their linked child's document
 *     (uploaded_files_select allows is_guardian_of), but the parent role deliberately
 *     holds NO documents.view (20260101000003: "Portal access to linked children only,
 *     via guardian link, not permissions"). So a permitted file was undeliverable —
 *     a product gap, not an exposure.
 *   - if `documents.view` were ever granted to the parent role, the same route would
 *     hand that parent EVERY student's documents in the school, because nothing tied
 *     the file to the child. That is the exposure, one permission edit away.
 *
 * The relationship is therefore checked explicitly, in the same shape as the RLS policy:
 * permission OR an active guardian/own-student relationship to the exact student this
 * file belongs to.
 */
export async function canReadFile(ctx: SchoolCtx, id: string): Promise<{ storage_path: string; file_name: string; mime_type: string } | null> {
  if (!isUuid(id)) return null;
  const hasPerm = can(ctx, "documents.view");
  const f = await withUser(ctx.userId, (db) => one<{
    storage_path: string; file_name: string; mime_type: string;
    permitted: boolean; related: boolean;
  }>(db,
    `select f.storage_path, f.file_name, f.mime_type,
            public.has_permission(f.school_id,'documents.view') as permitted,
            (f.student_id is not null and (
               public.is_guardian_of(f.school_id, f.student_id) or
               public.is_own_student(f.school_id, f.student_id))) as related
       from public.uploaded_files f
      where f.school_id = $1 and f.id = $2 and f.deletion_status = 'active'`,
    [ctx.schoolId, id]));
  if (!f) return null;
  // `hasPerm` is what the caller's SCHOOL CONTEXT says (ctx.perms); `permitted` is what the
  // database says for the same user. They must agree — if they disagree, something upstream
  // is stale or forged and the answer is no.
  // The rule is the SAME as the RLS policy, deliberately:
  //   permission covers every document in the school (an office may open any file), OR
  //   an active relationship to the exact student on the file.
  // Holding the permission is therefore not a bypass — it is the staff path, and it is
  // what "documents.view" means. What was missing was the second half.
  const facts = {
    hasPermission: hasPerm,
    rowPermission: f.permitted,
    related: f.related,
    keyForSchool: isKeyForSchool(f.storage_path, ctx.schoolId),
  };
  if (!mayReadFile(facts)) return null;
  return { storage_path: f.storage_path, file_name: f.file_name, mime_type: f.mime_type };
}

export async function downloadUrl(ctx: SchoolCtx, id: string, inline: boolean): Promise<string | null> {
  const f = await canReadFile(ctx, id);
  if (!f) return null;
  return storage.presignDownload({ key: f.storage_path, fileName: f.file_name, mime: f.mime_type, inline });
}

export async function filesOverview(ctx: SchoolCtx, f: { studentId?: string }) {
  need(ctx, "documents.view");
  return withUser(ctx.userId, async (db) => {
    const where = ["f.school_id = $1"];
    const params: unknown[] = [ctx.schoolId];
    if (f.studentId && isUuid(f.studentId)) {
      params.push(f.studentId);
      where.push(`f.student_id = $${params.length}`);
    }
    const list = await rows<FileRow>(db,
      `select f.id, f.file_name, f.doc_type, f.mime_type, f.size_bytes, f.created_at,
              st.first_name || ' ' || st.last_name as student, p.full_name as uploader
       from public.uploaded_files f
       left join public.students st on st.school_id = f.school_id and st.id = f.student_id
       left join public.profiles p on p.id = f.uploaded_by
       where ${where.join(" and ")} and f.deletion_status = 'active' order by f.created_at desc limit 100`, params);
    return { list };
  });
}

export async function filesForStudent(ctx: SchoolCtx, studentId: string): Promise<FileRow[]> {
  // 🟢 PERMANENT FIX: Added missing permission check
  need(ctx, "documents.view");
  return withUser(ctx.userId, (db) => rows<FileRow>(db,
    `select f.id, f.file_name, f.doc_type, f.mime_type, f.size_bytes, f.created_at,
            st.first_name || ' ' || st.last_name as student, p.full_name as uploader
     from public.uploaded_files f
     left join public.students st on st.school_id = f.school_id and st.id = f.student_id
     left join public.profiles p on p.id = f.uploaded_by
     where f.school_id = $1 and f.student_id = $2 and f.deletion_status = 'active' order by f.created_at desc`, [ctx.schoolId, studentId]));
}

export async function deleteFile(ctx:SchoolCtx,id:string){
  need(ctx,"documents.manage");if(!isUuid(id))return false;
  const requested=await withUser(ctx.userId,(db)=>one<{storage_path:string|null}>(db,"select public.request_file_deletion($1,$2) as storage_path",[ctx.schoolId,id]));
  if(!requested?.storage_path||!isKeyForSchool(requested.storage_path,ctx.schoolId))return false;
  try{
    await storage.remove(requested.storage_path);
    await withUser(ctx.userId,(db)=>db.query("select public.finish_file_deletion($1,$2,true,null)",[ctx.schoolId,id]));
    return true;
  }catch(error){
    const kind=(error as {name?:string}).name??"storage-error";
    await withUser(ctx.userId,(db)=>db.query("select public.finish_file_deletion($1,$2,false,$3)",[ctx.schoolId,id,kind])).catch(()=>undefined);
    console.error("[files] deletion queued for retry",kind);return false;
  }
}