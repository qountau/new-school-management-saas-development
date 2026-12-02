import "server-only";
import type { S3Client } from "@aws-sdk/client-s3";
import { deleteObject, headObject, listObjectPage, listObjects, makeClient, presignDownload, presignUpload, type R2Config } from "./presign";

/** Cloudflare R2 settings from the environment. R2_ENDPOINT is only for testing against another S3-compatible server. */
function config(): R2Config | null {
  const account = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  if (!accessKeyId || !secretAccessKey || !bucket || (!account && !process.env.R2_ENDPOINT)) return null;
  return { endpoint: process.env.R2_ENDPOINT || `https://${account}.r2.cloudflarestorage.com`, bucket, accessKeyId, secretAccessKey };
}

export const storageConfigured = () => config() !== null;

const g = globalThis as typeof globalThis & { __r2?: { key: string; client: S3Client } };
function connect(): { c: R2Config; client: S3Client } {
  const c = config();
  if (!c) throw Object.assign(new Error("File storage is not configured"), { code: "55000" });
  const key = `${c.endpoint}|${c.bucket}|${c.accessKeyId}`;
  if (g.__r2?.key !== key) g.__r2 = { key, client: makeClient(c) };
  return { c, client: g.__r2.client };
}

export const storage = {
  presignUpload: (o: Parameters<typeof presignUpload>[2]) => { const { c, client } = connect(); return presignUpload(client, c, o); },
  presignDownload: (o: Parameters<typeof presignDownload>[2]) => { const { c, client } = connect(); return presignDownload(client, c, o); },
  head: (key: string) => { const { c, client } = connect(); return headObject(client, c, key); },
  remove: (key: string) => { const { c, client } = connect(); return deleteObject(client, c, key); },
  list: (prefix?: string) => { const { c, client } = connect(); return listObjects(client, c, prefix); },
  listPage: (o: Parameters<typeof listObjectPage>[2]) => { const { c, client } = connect(); return listObjectPage(client,c,o); },
};

// Export for direct use in cron jobs
export { listObjects, deleteObject } from "./presign";
