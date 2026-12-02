// S3-compatible (Cloudflare R2) signing. Config is passed in so this can be tested without environment variables.
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { sha256HexToBase64 } from "./keys";

export type R2Config = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string };

export function makeClient(c: R2Config): S3Client {
  return new S3Client({
    region: "auto",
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

export async function headObject(client: S3Client, c: R2Config, key: string): Promise<{ size: number; contentType: string | null } | null> {
  try {
    const r = await client.send(new HeadObjectCommand({ Bucket: c.bucket, Key: key }));
    return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? null };
  } catch (e) {
    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

export async function deleteObject(client: S3Client, c: R2Config, key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: key }));
}

export async function listObjects(client: S3Client, c: R2Config, prefix?: string): Promise<Array<{ key: string; size: number; lastModified: Date }>> {
  const objects: Array<{ key: string; size: number; lastModified: Date }> = [];
  let continuationToken: string | undefined;

  do {
    const response = await client.send(new ListObjectsV2Command({
      Bucket: c.bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }));

    if (response.Contents) {
      for (const obj of response.Contents) {
        if (obj.Key && obj.LastModified) {
          objects.push({
            key: obj.Key,
            size: obj.Size ?? 0,
            lastModified: obj.LastModified,
          });
        }
      }
    }

    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);

  return objects;
}
