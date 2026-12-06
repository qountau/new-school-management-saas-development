// S3-compatible (Cloudflare R2) signing. Config is passed in so this can be tested without environment variables.
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { ChecksumMode, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { sha256HexToBase64 } from "./keys";

export type R2Config = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };

/**
 * R2 is reached over the public internet, and the SDK's default handler waits forever: both
 * `connectionTimeout` and `requestTimeout` default to 0. MEASURED against a server that accepts
 * the connection and never answers (a stalled Cloudflare edge, not a DNS failure), the shipped
 * client left `deleteObject` pending past 120 s — bounded only by the platform killing the
 * function. A cleanup run then loses its lease mid-sweep and an upload reports nothing.
 *
 * `requestTimeout` on its own is NOT enough: @smithy/node-http-handler only logs a warning and
 * keeps waiting unless `throwOnRequestTimeout` is set (MEASURED: still pending at 30 s).
 *
 * The per-attempt bound is not the whole story, because the SDK retries a timeout: MEASURED at
 * requestTimeout 15 s with the default 3 attempts, one stalled delete took 45.1 s to reject —
 * most of the cleanup cron's 60 s `maxDuration` spent on a single object. So the attempt count
 * is pinned as well, and the three numbers are chosen together: a stalled object store costs at
 * most ~24 s, leaving the rest of the budget for the objects that do respond.
 */
const CONNECTION_TIMEOUT_MS = 4_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 3;

export function makeClient(c: R2Config): S3Client {
  return new S3Client({
    region: "auto",
    requestHandler: new NodeHttpHandler({
      connectionTimeout: CONNECTION_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      throwOnRequestTimeout: true,
    }),
    maxAttempts: MAX_ATTEMPTS,
    endpoint: c.endpoint,
    forcePathStyle: true, // https://<account>.r2.cloudflarestorage.com/<bucket>/<key>: one predictable host for CORS and CSP
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    // R2 does not implement the SDK's default CRC32 flexible checksums; only compute them when an operation requires it.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

/**
 * Short-lived URL the BROWSER uses to PUT one file straight into the private bucket.
 * Content-Type, Content-Length and the SHA-256 are part of the signature: R2 refuses anything that differs,
 * so a browser cannot upload a different type, a larger file or different bytes than the server approved.
 */
export async function presignUpload(client: S3Client, c: R2Config, o: { key: string; mime: string; size: number; sha256: string; expiresIn?: number }) {
  const b64 = sha256HexToBase64(o.sha256);
  const url = await getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: c.bucket, Key: o.key, ContentType: o.mime, ContentLength: o.size, ChecksumSHA256: b64 }),
    { expiresIn: o.expiresIn ?? 300, signableHeaders: new Set(["content-type", "content-length"]), unhoistableHeaders: new Set(["x-amz-checksum-sha256"]) },
  );
  return { url, headers: { "Content-Type": o.mime, "x-amz-checksum-sha256": b64 } as Record<string, string> };
}

export async function presignDownload(client: S3Client, c: R2Config, o: { key: string; fileName: string; mime: string; inline: boolean; expiresIn?: number }) {
  const ascii = o.fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const disposition = `${o.inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(o.fileName)}`;
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: c.bucket, Key: o.key, ResponseContentDisposition: disposition, ResponseContentType: o.mime }),
    { expiresIn: o.expiresIn ?? 60 },
  );
}

export async function headObject(client: S3Client, c: R2Config, key: string): Promise<{ size: number; contentType: string | null; checksumSha256: string | null } | null> {
  try {
    const r = await client.send(new HeadObjectCommand({ Bucket: c.bucket, Key: key, ChecksumMode: ChecksumMode.ENABLED }));
    return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? null, checksumSha256: r.ChecksumSHA256 ?? null };
  } catch (e) {
    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

export async function deleteObject(client: S3Client, c: R2Config, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: key }));
}

export async function listObjectPage(client:S3Client,c:R2Config,o:{prefix:string;continuationToken?:string;maxKeys?:number}){
  const response=await client.send(new ListObjectsV2Command({Bucket:c.bucket,Prefix:o.prefix,ContinuationToken:o.continuationToken,MaxKeys:Math.min(o.maxKeys??500,1000)}));
  const objects=(response.Contents??[]).flatMap((item)=>item.Key&&item.LastModified?[{key:item.Key,size:item.Size??0,lastModified:item.LastModified}]:[]);
  return{objects,nextToken:response.IsTruncated?response.NextContinuationToken:undefined};
}
export async function listObjects(client:S3Client,c:R2Config,prefix=""){
  const objects:Array<{key:string;size:number;lastModified:Date}>=[];let continuationToken:string|undefined;
  do{const page=await listObjectPage(client,c,{prefix,continuationToken});objects.push(...page.objects);continuationToken=page.nextToken;}while(continuationToken);
  return objects;
}
