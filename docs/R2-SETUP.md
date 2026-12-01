# Cloudflare R2 file storage: setup (about 15 minutes)

Student documents (birth certificates, admission forms, photos) are stored in a **private** Cloudflare R2 bucket.
Browsers upload straight to R2 with a one-time signed link, and open files through the app, which first checks the
user belongs to the school that owns the file. The bucket is never public.

Check Cloudflare's current pricing and free allowance on their site before you commit; R2 has historically charged
no fee for data leaving the bucket.

## 1. Create the bucket
Cloudflare dashboard → **R2 Object Storage** → **Create bucket**. Name: `shuledesk-files` (any name; use it as
`R2_BUCKET`). Keep it **private**: do not enable "Public access" or the `r2.dev` URL. Pick the location closest to
your users (or leave automatic).

## 2. Create an API token (the app's credentials)
R2 → **Manage R2 API Tokens** → **Create API token** → permission **Object Read & Write** → limit it to the
`shuledesk-files` bucket only. Copy the **Access Key ID** and **Secret Access Key** (shown once). Your **Account ID** is on
the R2 overview page.

## 3. Allow browser uploads (CORS)
Bucket → **Settings** → **CORS Policy** → add (replace the origin with your real app address; add your preview domain
too if you test on one):
```json
[
  {
    "AllowedOrigins": ["https://app.yourdomain.com"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type", "x-amz-checksum-sha256"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```
Downloads do not need CORS because the browser is redirected to the file.

## 4. Set the environment variables (Vercel → Settings → Environment Variables)
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. Redeploy. Until all four are set, the Files page
shows "File storage is not set up yet" and uploads are off.

## 5. Prove it works
```bash
R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=shuledesk-files \
APP_URL=https://app.yourdomain.com npm run r2:selftest
```
It uploads and deletes a tiny test image and checks: approved upload works, the bucket is private, a tampered upload
(different type, different bytes, longer file) is refused, and CORS allows your app. Every line must say PASS.
Then upload a real file in the app and open it from the Files page.

## How it protects files
- The server decides the allowed type (PDF/JPG/PNG), size (10 MB) and SHA-256 **before** the browser may upload; R2
  refuses anything different. After the upload the server re-checks the object and only then records it.
- File names are cleaned and every object lives under `uploads/<school id>/`, which the database also enforces.
- A download needs a signed-in user of that school with the "view documents" permission; the link works for 60 seconds.
- Deleting a file deletes the record and the object.

## Good to know
- Files uploaded before this change were written to the server's temporary disk and are gone on serverless hosting;
  there is nothing to migrate on a fresh start.
- Not yet included: virus scanning, image resizing/thumbnails, and per-school storage quotas tied to the plan.
- Optional housekeeping: if an upload is interrupted after the file reached R2 but before it was recorded, an unused
  object stays behind. A lifecycle rule on the `uploads/` prefix is not suitable (it would also delete real files), so
  if this ever matters, ask for a small cleanup job that removes objects with no database record.
